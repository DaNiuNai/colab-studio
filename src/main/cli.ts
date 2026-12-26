import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { delimiter, dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { AccountInstance, Settings, State, Usage } from '../shared/types'
import type { Store } from './storage'

// "colab sessions" also lists remote assignments as [?]. "status" only lists local ones.
export function parseSessions(output: string): AccountInstance[] {
  const rows = new Map<string, AccountInstance>()
  const invalid = () => Error('无法识别 Colab CLI 返回的实例列表，请检查版本后刷新。')
  let empty = false
  for (const raw of stripVTControlCharacters(output).split(/\r?\n/)) {
    const line = raw.trim()
    if (line === '[colab] No active sessions found on server.') {
      empty = true
      continue
    }
    // Ignore update notices, but never accept a truncated or malformed assignment.
    if (!line.includes('| Hardware:') && !line.includes('| Variant:')) continue
    const match = line.match(
      /^\[(.+)\] ([a-zA-Z0-9][\w.-]{0,254}) \| Hardware: ([\w.-]+) \| Shape: ([\w -]+) \| Variant: ([\w-]+)$/
    )
    if (!match) throw invalid()
    const [, alias, endpoint, hardware, shape, variant] = match
    const name = alias === '?' ? undefined : alias
    const previous = rows.get(endpoint)
    if (previous?.name && name && previous.name !== name) throw invalid()
    rows.set(endpoint, { endpoint, name: name ?? previous?.name, hardware, shape, variant })
  }
  if ((empty && rows.size) || (!empty && !rows.size)) throw invalid()
  return [...rows.values()]
}

export function parseUsage(output: string): Usage {
  const get = (pattern: RegExp): number => {
    const value = output.match(pattern)?.[1]
    if (!value) throw Error('无法识别 Colab CLI 返回的用量，请检查版本。')
    return Number(value.replaceAll(',', ''))
  }
  return {
    balance: get(/Current balance:\s*([\d,.]+)/i),
    rate: get(/Usage rate:\s*([\d,.]+)/i),
    active: get(/Active assignments:\s*([\d,]+)/i),
    time: Date.now()
  }
}
export function message(e: unknown): string {
  return e instanceof Error ? e.message : '操作失败。'
}
export function scrub(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/https?:\/\/[^\s]+/gi, '[链接]')
    .replace(/(Bearer\s+|(?:token|authorization|api[_-]?key|code)[=:]\s*)\S+/gi, '$1***')
    .slice(-500)
}

export type RunOptions = {
  timeout?: number
  signal?: AbortSignal
  cwd?: string
  onLine?: (line: string) => void
  input?: string
  allowMissing?: boolean
}
export class Cli {
  private prompt?: { child: ChildProcessWithoutNullStreams; link?: string }
  constructor(
    private store: Store,
    private settings: () => Settings,
    private cloud: string,
    private onPrompt: (auth: State['auth']) => void,
    private open: (url: string) => void
  ) {}
  get bin(): string {
    return this.settings().cli || 'colab'
  }
  env(): NodeJS.ProcessEnv {
    // The CLI and SSH ProxyCommand must see the same profile as a terminal login.
    const env = { ...process.env }
    const home = homedir()
    const tmp = this.store.temp
    const path = env.PATH || env.Path || ''
    const dirs = [
      join(home, '.local', 'bin'),
      join(home, '.cargo', 'bin'),
      '/usr/local/bin',
      '/opt/homebrew/bin'
    ]
    if (process.platform === 'win32')
      dirs.push(join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH'))
    const preferred = isAbsolute(this.bin) ? [dirname(this.bin)] : []
    delete env.Path
    delete env.CIVITAI_API_KEY
    return {
      ...env,
      PATH: [...preferred, path, ...dirs].filter(Boolean).join(delimiter),
      TMP: tmp,
      TEMP: tmp,
      TMPDIR: tmp,
      PYTHONDONTWRITEBYTECODE: '1',
      PYTHONUNBUFFERED: '1',
      PYTHONUTF8: '1',
      NO_COLOR: '1',
      COLUMNS: '4096'
    }
  }
  spawn(bin: string, args: string[], cwd = this.store.temp): ChildProcessWithoutNullStreams {
    return spawn(bin, args, {
      cwd,
      env: this.env(),
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: 'pipe'
    })
  }
  driveAuth(action: 'open' | 'confirm' | 'cancel'): void {
    const p = this.prompt
    if (!p) throw Error('当前没有待处理的授权。')
    if (action === 'open') {
      if (p.link) this.open(p.link)
      return
    }
    this.prompt = undefined
    this.onPrompt(undefined)
    if (action === 'cancel') p.child.kill()
    else p.child.stdin.end('\n')
  }
  run(args: string[], opts: RunOptions = {}, bin = this.bin): Promise<string> {
    opts.signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      const child = this.spawn(bin, args, opts.cwd)
      let text = '',
        failure = '',
        url: string | undefined,
        sent = false
      const interrupt = (reason: string): void => {
        failure = reason
        child.kill()
        // A launcher may leave its pipes open in a descendant after it exits.
        child.stdin.destroy()
        child.stdout.destroy()
        child.stderr.destroy()
      }
      const abort = (): void => interrupt('操作已中止')
      const timer = setTimeout(() => interrupt(`${args[0]} 等待超时`), opts.timeout ?? 90000)
      opts.signal?.addEventListener('abort', abort, { once: true })
      child.stdin.on('error', () => {})
      const mounting = args[0] === 'drivemount'
      if (!mounting) child.stdin.end(opts.input)
      for (const stream of [child.stdout, child.stderr]) {
        let buffer = ''
        stream.setEncoding('utf8')
        stream.on('data', (chunk: string) => {
          const clean = stripVTControlCharacters(chunk)
          text = (text + clean).slice(-2_000_000)
          if (/Enter the authorization code:|To authorize colab-cli, visit this URL/i.test(text)) {
            failure = '本机 Colab CLI 需要登录。请在终端运行 colab usage 完成登录，然后刷新用量。'
            child.kill()
            return
          }
          const lines = (buffer + clean).split(/[\r\n]/)
          buffer = lines.pop() || ''
          for (const line of lines) {
            const link = line.match(
              /https:\/\/(?:accounts\.google\.com|colab\.research\.google\.com)\/[^\s]+/i
            )?.[0]
            if (mounting && link) {
              url = link
              if (this.prompt?.child === child && !this.prompt.link) {
                this.prompt.link = url
                this.onPrompt({ canOpen: true })
              }
            }
            if (line.trim() && !link) opts.onLine?.(line.trim())
          }
          if (mounting && !sent && /Press Enter after you have granted access/i.test(text)) {
            sent = true
            if (this.prompt) {
              failure = '请先完成另一项授权。'
              child.kill()
              return
            }
            this.prompt = { child, link: url }
            this.onPrompt({ canOpen: !!url })
          }
        })
      }
      child.once('error', () => {
        failure = `无法启动 ${bin}，请检查可执行文件和设置中的 CLI 路径。`
      })
      child.once('close', (code) => {
        clearTimeout(timer)
        opts.signal?.removeEventListener('abort', abort)
        if (this.prompt?.child === child) {
          this.prompt = undefined
          this.onPrompt(undefined)
        }
        if (failure) return reject(Error(failure))
        if (
          code !== 0 &&
          !(opts.allowMissing && text.includes(`Session '${args[2]}' not found.`))
        ) {
          const detail = sent
            ? '请重新完成 Google 授权。'
            : scrub(text.trim().split('\n').slice(-2).join(' '))
          return reject(Error(`${args[0]} 执行失败。${detail}`))
        }
        resolve(text)
      })
    })
  }
  async usage(signal?: AbortSignal): Promise<Usage> {
    return parseUsage(await this.run(['usage'], { timeout: 300000, signal }))
  }
  async sessions(signal?: AbortSignal): Promise<AccountInstance[]> {
    return parseSessions(await this.run(['sessions'], { timeout: 45000, signal }))
  }
  async exec(
    name: string,
    script: { start: string; timeoutSeconds?: number } | 'stop' | 'index' | 'download',
    options: object,
    opts: RunOptions = {}
  ): Promise<string> {
    const read = (name: string): string => readFileSync(join(this.cloud, name + '.py'), 'utf8')
    // Colab executes stdin in the session kernel, without a local cloud package.
    const starting = typeof script === 'object'
    if (starting && !/^[a-z][a-z0-9_]*$/.test(script.start)) throw Error('应用脚本名无效。')
    const prelude = starting || script === 'stop' ? read('server') + '\n' : ''
    const input =
      'import json\nstudio_options=json.loads(' +
      JSON.stringify(JSON.stringify(options)) +
      ')\n' +
      prelude +
      read(starting ? script.start : script)
    const timeout = script === 'download' ? 1800 : starting ? (script.timeoutSeconds ?? 1200) : 180
    return this.run(['exec', '-s', name, '--timeout', String(timeout)], {
      input,
      timeout: script === 'download' ? 6 * 3600000 : (timeout + 30) * 1000,
      ...opts
    })
  }
  async upload(
    name: string,
    file: string,
    content: string,
    opts: Pick<RunOptions, 'signal' | 'timeout'> = {}
  ): Promise<void> {
    const path = join(this.store.temp, randomUUID() + '.txt')
    try {
      writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
      await this.run(['upload', '-s', name, path, file], opts)
    } finally {
      if (existsSync(path)) rmSync(path, { force: true })
    }
  }
}
