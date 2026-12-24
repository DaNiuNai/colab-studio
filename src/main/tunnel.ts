import { createServer } from 'node:net'
import { rmSync } from 'node:fs'
import { basename } from 'node:path'
import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { Resources } from '../shared/types'
import type { Store } from './storage'
import { Cli, scrub } from './cli'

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
export async function stats(port: number): Promise<Resources> {
  const resp = await fetch(`http://127.0.0.1:${port}/system_stats`, {
    signal: AbortSignal.timeout(3300),
    redirect: 'error'
  })
  const { devices, system } = await resp.json()
  if (!resp.ok || !devices?.length || !system) throw Error('未收到 ComfyUI 设备信息。')
  const d = devices[0]
  return {
    gpu: d.name,
    free: d.vram_free,
    total: d.vram_total,
    ram: system.ram_total,
    ramFree: system.ram_free
  }
}

export class Tunnel {
  private child?: ChildProcessWithoutNullStreams
  private dir?: string
  constructor(
    private store: Store,
    private cli: Cli,
    private lost: (msg: string) => void
  ) {}
  close(): void {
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
    if (!/^comfy-[a-f0-9]{16}$/.test(name)) throw Error('会话名称无效。')
    const command = basename(this.cli.bin)
    if (!/^[\w.-]+$/.test(command)) throw Error('CLI 文件名只能含字母、数字、下划线、点和短横线。')
    const port = await listen(preferred).catch(() => listen(0))
    const cwd = (this.dir = this.store.runFolder())
    try {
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
          `127.0.0.1:${port}:127.0.0.1:8188`,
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
        if (this.child === child && ready) this.lost('SSH 连接已中断。' + error)
      })
      const deadline = Date.now() + 90000
      while (Date.now() < deadline && !ended) {
        signal.throwIfAborted()
        const ok = await stats(port).then(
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
      throw Error('无法连接 ComfyUI。' + error)
    } catch (e) {
      this.close()
      throw e
    }
  }
}
