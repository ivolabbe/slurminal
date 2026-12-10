/**
 * SSH access to the cluster through the user's own OpenSSH master connection.
 *
 * The cluster asks for a 2FA code after the SSH key, so the app cannot log in
 * by itself. It runs every command through the master the user opened in a
 * terminal (`ssh -fN <host>`, with ControlMaster/ControlPath in ~/.ssh/config)
 * and never starts a login of its own: with `ControlMaster=no` and
 * `ProxyCommand=false`, ssh uses the master's socket when it exists and
 * otherwise fails on this machine without contacting the server.
 *
 * Command output is gzipped on the cluster and unpacked here, so a refresh
 * costs a few kB of network traffic.
 */

import { execFile } from 'child_process'
import { gunzipSync } from 'zlib'
import type { ConnectionStatus } from '../shared/types'

const CHECK_INTERVAL_MS = 60_000 // how often to look for a master while disconnected (local socket only)
const EXEC_TIMEOUT_MS = 60_000
const MAX_BUFFER_BYTES = 16 * 1024 * 1024
const MAX_PARALLEL = 3 // sessions on the shared master at once (sshd MaxSessions is 10)

export type StatusCallback = (status: ConnectionStatus) => void

export class SSHManager {
  private statusCb: StatusCallback | null = null
  private currentStatus: ConnectionStatus = 'disconnected'
  private checkTimer: ReturnType<typeof setInterval> | null = null
  private running = 0
  private waiting: (() => void)[] = []

  constructor(
    private readonly host: string,
    private readonly user: string,
    private readonly sshBinary = 'ssh'
  ) {}

  /** Register a callback that fires on every status change. */
  onStatusChange(cb: StatusCallback): void {
    this.statusCb = cb
  }

  /** Current connection status. */
  get status(): ConnectionStatus {
    return this.currentStatus
  }

  /** ssh options that use the running master and never open a login. */
  sshArgs(): string[] {
    return ['-l', this.user, '-o', 'ControlMaster=no', '-o', 'ProxyCommand=false', '-n', '-T']
  }

  /**
   * Check for a running master. Sets 'connected' if there is one; otherwise sets
   * 'disconnected', keeps checking every CHECK_INTERVAL_MS, and throws.
   */
  async connect(): Promise<void> {
    if (await this.masterRunning()) {
      this.stopChecking()
      this.setStatus('connected')
      return
    }
    this.setStatus('disconnected')
    this.startChecking()
    throw new Error(`No ssh master for ${this.user}@${this.host}; open one with: ssh -fN ${this.host}`)
  }

  /** Run a command on the cluster through the master and return its stdout. */
  async exec(command: string): Promise<string> {
    await this.acquire()
    try {
      return await this.run(command)
    } finally {
      this.release()
    }
  }

  /** Stop checking for a master. The master itself belongs to the user and stays open. */
  dispose(): void {
    this.stopChecking()
    this.setStatus('disconnected')
  }

  // -----------------------------------------------------------------------
  // Private
  // -----------------------------------------------------------------------

  private run(command: string): Promise<string> {
    const remote = `set -o pipefail; ( ${command} ) | gzip -c`
    return new Promise((resolve, reject) => {
      execFile(
        this.sshBinary,
        [...this.sshArgs(), this.host, remote],
        { encoding: 'buffer', maxBuffer: MAX_BUFFER_BYTES, timeout: EXEC_TIMEOUT_MS },
        (err, stdout, stderr) => {
          const errText = stderr.toString().trim()
          const exitCode = (err as { code?: unknown } | null)?.code
          // As before: a non-zero exit fails the command only when it wrote to stderr.
          if (err && (typeof exitCode !== 'number' || errText)) {
            reject(new Error(`SSH command failed (code ${exitCode}): ${errText || err.message}`))
            return
          }
          try {
            resolve(gunzipSync(stdout).toString('utf-8'))
          } catch (e) {
            reject(new Error(`SSH command output is not gzip (code ${exitCode}): ${e}`))
          }
        }
      )
    })
  }

  private masterRunning(): Promise<boolean> {
    return new Promise((resolve) => {
      execFile(this.sshBinary, ['-l', this.user, '-O', 'check', this.host], { timeout: 10_000 }, (err) =>
        resolve(!err)
      )
    })
  }

  private startChecking(): void {
    if (this.checkTimer) return
    this.checkTimer = setInterval(() => {
      this.connect().catch(() => {
        /* still no master; keep checking */
      })
    }, CHECK_INTERVAL_MS)
  }

  private stopChecking(): void {
    if (this.checkTimer) {
      clearInterval(this.checkTimer)
      this.checkTimer = null
    }
  }

  private async acquire(): Promise<void> {
    if (this.running < MAX_PARALLEL) {
      this.running++
      return
    }
    await new Promise<void>((resolve) => this.waiting.push(resolve))
  }

  private release(): void {
    const next = this.waiting.shift()
    if (next) next() // hand the slot to the next command
    else this.running--
  }

  private setStatus(status: ConnectionStatus): void {
    if (status === this.currentStatus) return
    this.currentStatus = status
    this.statusCb?.(status)
  }
}
