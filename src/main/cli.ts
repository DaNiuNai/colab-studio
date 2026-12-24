import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { existsSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { delimiter, dirname, join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { stripVTControlCharacters } from 'node:util'
import type { Settings, State, Usage } from '../shared/types'
import type { Store } from './storage'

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
  private prompt?: { child: ChildProcessWithoutNullStreams; link?: string; kind: 'drive' | 'login' }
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
    const env = { ...process.env },
      home = homedir(),
      base = join(this.store.root, 'cli'),
      tmp = this.store.temp
    const path = env.PATH || env.Path || ''
    const dirs = [
      join(home, '.local', 'bin'),
      join(home, '.cargo', 'bin'),
      '/usr/local/bin',
      '/opt/homebrew/bin'
    ]
    if (process.platform === 'win32')
      dirs.push(join(env.SystemRoot || 'C:\\Windows', 'System32', 'OpenSSH'))
    if (isAbsolute(this.bin)) dirs.unshift(dirname(this.bin))
    delete env.Path
    delete env.CIVITAI_API_KEY
    return {
      ...env,
      PATH: [...dirs, path].join(delimiter),
      USERPROFILE: base,
      HOME: base,
      XDG_CONFIG_HOME: join(base, '.config'),
      XDG_CACHE_HOME: join(base, '.cache'),
      APPDATA: base,
      LOCALAPPDATA: base,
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
  auth(value?: string, open = false): void {
    const p = this.prompt
    if (!p) throw Error('当前没有待处理的授权。')
    if (open) {
      if (p.link) this.open(p.link)
      return
    }
    this.prompt = undefined
    this.onPrompt(undefined)
    if (value === undefined) p.child.kill()
    else p.child.stdin.end((p.kind === 'drive' ? '' : value.trim()) + '\n')
  }
  run(args: string[], opts: RunOptions = {}, bin = this.bin): Promise<string> {
    opts.signal?.throwIfAborted()
    return new Promise((resolve, reject) => {
      const child = this.spawn(bin, args, opts.cwd)
      let text = '',
        failure = '',
        url: string | undefined,
        sent = false
      const abort = (): void => {
        failure = '操作已中止'
        child.kill()
      }
      const timer = setTimeout(() => {
        failure = `${args[0]} 等待超时`
        child.kill()
      }, opts.timeout ?? 90000)
      opts.signal?.addEventListener('abort', abort, { once: true })
      child.stdin.on('error', () => {})
      if (opts.input !== undefined) child.stdin.end(opts.input)
      for (const stream of [child.stdout, child.stderr]) {
        let buffer = ''
        stream.setEncoding('utf8')
        stream.on('data', (chunk: string) => {
          const clean = stripVTControlCharacters(chunk)
          text = (text + clean).slice(-2_000_000)
          const lines = (buffer + clean).split(/[\r\n]/)
          buffer = lines.pop() || ''
          for (const line of lines) {
            const link = line.match(
              /https:\/\/(?:accounts\.google\.com|colab\.research\.google\.com)\/[^\s]+/i
            )?.[0]
            if (link) {
              url = link
              if (this.prompt?.child === child && !this.prompt.link) {
                this.prompt.link = url
                this.onPrompt({ kind: this.prompt.kind, canOpen: true })
                if (this.prompt.kind === 'login') this.open(url)
              }
            }
            if (line.trim() && !link) opts.onLine?.(line.trim())
          }
          if (
            !sent &&
            /Enter the authorization code:|Press Enter after you have granted access/i.test(text)
          ) {
            sent = true
            if (this.prompt) {
              failure = '请先完成另一项授权。'
              child.kill()
              return
            }
            const kind = /Enter the authorization code:/i.test(text) ? 'login' : 'drive'
            this.prompt = { child, link: url, kind }
            this.onPrompt({ kind, canOpen: !!url })
            if (url && kind === 'login') this.open(url)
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
  async exec(
    name: string,
    script: 'start' | 'stop' | 'index' | 'download',
    options: object,
    opts: RunOptions = {}
  ): Promise<string> {
    const py = readFileSync(join(this.cloud, script + '.py'), 'utf8')
    const input =
      'import json\nstudio_options=json.loads(' +
      JSON.stringify(JSON.stringify(options)) +
      ')\n' +
      py
    const timeout = script === 'download' ? 1800 : script === 'start' ? 1200 : 180
    return this.run(['exec', '-s', name, '--timeout', String(timeout)], {
      input,
      timeout: script === 'download' ? 6 * 3600000 : (timeout + 30) * 1000,
      ...opts
    })
  }
  async upload(name: string, file: string, content: string): Promise<void> {
    const path = join(this.store.temp, randomUUID() + '.txt')
    try {
      writeFileSync(path, content, { mode: 0o600, flag: 'wx' })
      await this.run(['upload', '-s', name, path, file])
    } finally {
      if (existsSync(path)) rmSync(path, { force: true })
    }
  }
}
