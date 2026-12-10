/**
 * SLURM data fetcher for OzStar.
 *
 * Runs SLURM commands in parallel over SSH, parses the JSON output,
 * and returns a typed ClusterData snapshot.
 */

import type { ClusterData } from '../shared/types'
import type { SSHManager } from './ssh'
import { parseMyJobs, parseNodeSummary, parseTopUsers, parseFairShare, parseQuota } from './slurm-parser'

export class SlurmFetcher {
  private commands: Record<string, string>

  constructor(
    private ssh: SSHManager,
    private user: string
  ) {
    // The cluster reduces each output with jq to the fields the parsers read, so a
    // refresh moves ~75 kB (~5 kB gzipped) instead of ~280 MB (2026-12-10: the full
    // `squeue --all --json` was 227 MB, `sacct --json` 52 MB, `sshare --json` 3.9 MB).
    this.commands = {
      squeue:
        `squeue -u ${user} --json | jq -c '{jobs: [.jobs[] | {job_id, name, user_name, job_state, partition, ` +
        `cpus, memory_per_cpu, node_count, nodes, time_limit, submit_time, start_time, state_reason, standard_output}]}'`,
      // Running cores per user, in the shape of `squeue --all --json` that parseTopUsers reads.
      squeueAll:
        `squeue -h -t R -o '%u %C' | jq -n -R -c '{jobs: ([inputs | select(length > 0) | split(" ")] | group_by(.[0]) ` +
        `| map({user_name: .[0][0], job_state: ["RUNNING"], cpus: {number: (map(.[1] | tonumber) | add)}}))}'`,
      sinfo:
        `sinfo --json | jq -c '{sinfo: [.sinfo[] | {node: {state: .node.state}, nodes: {nodes: .nodes.nodes}, ` +
        `cpus: {allocated: .cpus.allocated, idle: .cpus.idle, total: .cpus.total}}]}'`,
      sshare:
        `sshare -u ${user} --json | jq -c '{shares: {shares: [.shares.shares[] | select(.name == "${user}") ` +
        `| {name, fairshare, effective_usage, shares}]}}'`,
      // The 50 most recently ended jobs of the last 24 h (an array run can leave thousands).
      sacct:
        `sacct -u ${user} --starttime=now-24hours --json | jq -c '{jobs: ([.jobs[] | select(.time.end > 0)] ` +
        `| sort_by(.time.end) | .[-50:] | map({job_id, name, state: {current: .state.current, reason: .state.reason}, ` +
        `time: {elapsed: .time.elapsed, submission: .time.submission, start: .time.start, limit: .time.limit}, ` +
        `association: {user: .association.user}, exit_code: {return_code: .exit_code.return_code}, allocation_nodes, ` +
        `tres: {allocated: [.tres.allocated[]? | select(.type == "cpu")], requested: [.tres.requested[]? | select(.type == "mem")]}, ` +
        `partition, nodes}))}'`,
      quota: 'quota -vs 2>/dev/null',
    }
  }

  /** Fetch all SLURM data in parallel, parse, and return a ClusterData snapshot. */
  async fetchAll(): Promise<ClusterData> {
    const [squeueRaw, squeueAllRaw, sinfoRaw, sshareRaw, sacctRaw, quotaRaw] = await Promise.all([
      this.ssh.exec(this.commands.squeue),
      this.ssh.exec(this.commands.squeueAll),
      this.ssh.exec(this.commands.sinfo),
      this.ssh.exec(this.commands.sshare),
      this.ssh.exec(this.commands.sacct),
      this.ssh.exec(this.commands.quota).catch(() => ''),
    ])

    const squeueJson = JSON.parse(squeueRaw)
    const squeueAllJson = JSON.parse(squeueAllRaw)
    const sinfoJson = JSON.parse(sinfoRaw)
    const sshareJson = JSON.parse(sshareRaw)
    const sacctJson = JSON.parse(sacctRaw)

    return {
      my_jobs: parseMyJobs(squeueJson, sacctJson),
      node_summary: parseNodeSummary(sinfoJson),
      top_users: parseTopUsers(squeueAllJson),
      fair_share: parseFairShare(sshareJson, this.user),
      quota: parseQuota(quotaRaw),
      last_updated: new Date().toISOString(),
    }
  }

  /** Fetch the last N lines of a remote file (e.g. job stdout log). */
  async fetchLogTail(path: string, lines = 4): Promise<string> {
    return this.ssh.exec(`tail -n ${lines} ${path}`)
  }
}
