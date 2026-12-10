import { describe, it, expect, afterEach } from 'vitest'
import { join } from 'path'
import { SSHManager } from '../src/main/ssh'

const FAKE_SSH = join(__dirname, 'fixtures', 'fake-ssh.sh')

describe('SSHManager', () => {
  afterEach(() => {
    delete process.env.FAKE_SSH_MASTER
  })

  it('only uses the existing master, never opens a login', () => {
    const args = new SSHManager('host', 'me').sshArgs()
    expect(args.join(' ')).toContain('-o ControlMaster=no')
    expect(args.join(' ')).toContain('-o ProxyCommand=false')
  })

  it('connects when a master runs', async () => {
    const ssh = new SSHManager('host', 'me', FAKE_SSH)
    await ssh.connect()
    expect(ssh.status).toBe('connected')
    ssh.dispose()
  })

  it('reports disconnected without a master', async () => {
    process.env.FAKE_SSH_MASTER = '0'
    const ssh = new SSHManager('host', 'me', FAKE_SSH)
    await expect(ssh.connect()).rejects.toThrow(/No ssh master/)
    expect(ssh.status).toBe('disconnected')
    ssh.dispose()
  })

  it('returns the unzipped output of the remote command', async () => {
    const ssh = new SSHManager('host', 'me', FAKE_SSH)
    expect(await ssh.exec('echo hello; echo "{\\"a\\": 1}"')).toBe('hello\n{"a": 1}\n')
  })

  it('fails when the first command of a pipe fails with stderr', async () => {
    const ssh = new SSHManager('host', 'me', FAKE_SSH)
    await expect(ssh.exec('(echo oops >&2; exit 3) | cat')).rejects.toThrow(/code 3.*oops/)
  })

  it('runs many commands with at most a few at once', async () => {
    const ssh = new SSHManager('host', 'me', FAKE_SSH)
    const t0 = Date.now()
    const out = await Promise.all([1, 2, 3, 4, 5, 6, 7].map((i) => ssh.exec(`sleep 0.2; echo ${i}`)))
    expect(out).toEqual(['1\n', '2\n', '3\n', '4\n', '5\n', '6\n', '7\n'])
    expect(Date.now() - t0).toBeGreaterThanOrEqual(3 * 200) // 7 commands, 3 at a time: 3 rounds
  })
})
