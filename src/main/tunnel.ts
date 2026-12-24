import { createServer } from 'node:net'
import { rmSync } from 'node:fs'
import { basename } from 'node:path'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Application } from './apps'
import type { Store } from './storage'
import { Cli, scrub } from './cli'

// SSH binds after key generation. Other apps can request the same port in that gap.
const reserved = new Set<number>()

function listen(port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(port, '127.0.0.1', () => {
      const address = srv.address()
      srv.close(() =>
        address && typeof address !== 'string'
          ? resolve(address.port)
          : reject(Error('无法选择端口。'))
      )
    })
  })
}

export class Tunnel {
  private child?: ChildProcessWithoutNullStreams
  private dir?: string
  private port?: number
  constructor(
    private store: Store,
    private cli: Cli,
    private app: Application,
    private lost: (msg: string) => void
  ) {}
  close(): void {
    if (this.port) reserved.delete(this.port)
    this.port = undefined
    const child = this.child
    this.child = undefined
    if (child?.pid && child.exitCode === null) {
      try {
        if (process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM')
        else child.kill()
      } catch {
        child.kill()
      }
    }
    if (this.dir) {
      try {
        rmSync(this.dir, { recursive: true, force: true })
      } catch {
        /* Retry temporary cleanup on next start. */
      }
    }
    this.dir = undefined
  }
  async connect(name: string, preferred: number, signal: AbortSignal): Promise<number> {
    this.close()
    if (
      !/^[a-z][a-z0-9]*-[a-f0-9]{16}$/.test(name) ||
      !name.startsWith(this.app.sessionPrefix + '-')
    )
      throw Error('会话名称无效。')
    const command = basename(this.cli.bin)
    if (!/^[\w.-]+$/.test(command)) throw Error('CLI 文件名只能含字母、数字、下划线、点和短横线。')
    try {
      let port = await listen(preferred).catch(() => listen(0))
      while (reserved.has(port)) port = await listen(0)
      reserved.add(port)
      this.port = port
      const cwd = (this.dir = this.store.runFolder())
      await this.cli.run(
        ['-q', '-t', 'ed25519', '-N', '', '-f', './vm_key'],
        { cwd, signal, timeout: 20000 },
        'ssh-keygen'
      )
      signal.throwIfAborted()
      const child = (this.child = this.cli.spawn(
        'ssh',
        [
          '-F',
          'none',
          '-N',
          '-T',
          '-i',
          './vm_key',
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'IdentityAgent=none',
          '-o',
          'BatchMode=yes',
          '-o',
          'ConnectTimeout=50',
          '-o',
          'StrictHostKeyChecking=accept-new',
          '-o',
          'UserKnownHostsFile=./known_hosts',
          '-o',
          'ExitOnForwardFailure=yes',
          '-o',
          'ServerAliveInterval=30',
          '-o',
          `ProxyCommand=${command} ssh --proxy-mode -s ${name} -i ./vm_key`,
          '-L',
          `127.0.0.1:${port}:127.0.0.1:${this.app.remotePort}`,
          'root@colab-runtime'
        ],
        cwd
      ))
      let error = '',
        ended = false,
        ready = false
      child.on('error', () => {
        error = '找不到 OpenSSH 客户端。'
      })
      child.stderr.on('data', (d) => {
        error = scrub(error + d)
      })
      child.on('close', () => {
        ended = true
        if (this.child === child && ready) {
          this.close()
          this.lost('SSH 连接已中断。' + error)
        }
      })
      const deadline = Date.now() + 90000
      while (Date.now() < deadline && !ended) {
        signal.throwIfAborted()
        const ok = await this.app.probe(port).then(
          () => true,
          () => false
        )
        if (!ended && ok) {
          signal.throwIfAborted()
          ready = true
          return port
        }
        await sleep(550, undefined, { signal })
      }
      throw Error(`无法连接 ${this.app.name}。` + error)
    } catch (e) {
      this.close()
      throw e
    }
  }
}
