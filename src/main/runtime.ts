import { outputPath } from '../shared/apps'
import {
  isDownloading,
  type InstanceState,
  type InstanceInfo,
  type Log,
  type Session
} from '../shared/types'
import type { Application } from './apps'
import { message, scrub } from './cli'
import type { Studio } from './studio'
import { Tunnel } from './tunnel'

export class AppRuntime {
  readonly state: InstanceState
  readonly tunnel: Tunnel
  private launch?: Promise<void>
  private controller?: AbortController
  private stopping?: Promise<void>
  private statsRunning = false
  private disk?: Pick<NonNullable<InstanceState['stats']>, 'disk' | 'diskFree'>

  constructor(
    private studio: Studio,
    readonly app: Application,
    info: InstanceInfo,
    session?: Session
  ) {
    this.state = { ...info, session, phase: session ? 'recovery' : 'idle', hasStats: !!app.stats }
    this.tunnel = new Tunnel(studio.store, studio.cli, app, (text) => {
      if (this.state.phase !== 'ready') return
      this.update({
        phase: 'recovery',
        port: undefined,
        stats: undefined,
        error: '连接已断开，实例可能仍在计费。'
      })
      this.log(text, 'error')
    })
  }
  private update(change: Partial<InstanceState>): void {
    Object.assign(this.state, change)
    this.studio.update()
  }
  private checkpoint(stage: NonNullable<Session['stage']>): void {
    const session = this.state.session
    if (!session || session.stage === stage) return
    session.stage = stage
    this.studio.persistSessions()
  }
  private log(text: string, level: Log['level'] = 'info'): void {
    this.studio.log(this.app.name, text, level, this.state.id)
  }
  private error(e: unknown): void {
    const text = scrub(message(e))
    this.update({ error: text })
    this.log(text, 'error')
  }
  get busy(): boolean {
    return !!(this.state.session || this.launch || this.stopping)
  }
  markMissing(): void {
    if (this.state.phase === 'ready') this.tunnel.close()
    this.update({ listed: false, phase: 'recovery', port: undefined, stats: undefined })
  }
  async poll(): Promise<void> {
    const { port, session } = this.state
    if (!port || this.statsRunning || !this.app.stats) return
    this.statsRunning = true
    try {
      const data = await this.app.stats(port)
      if (port === this.state.port && session === this.state.session)
        this.update({ stats: { ...data, ...this.disk } })
    } catch {
      if (port === this.state.port && session === this.state.session)
        this.update({ stats: undefined })
    } finally {
      this.statsRunning = false
    }
  }
  private async release(force = false): Promise<void> {
    const { session } = this.state
    if (!session) return
    this.tunnel.close()
    this.checkpoint('stopping')
    this.update({ phase: 'stopping', port: undefined, stats: undefined, warning: undefined })
    try {
      await this.studio.release(session, force)
    } catch (e) {
      this.update({ phase: 'recovery' })
      throw e
    }
    this.state.session = undefined
    this.state.phase = 'idle'
    this.studio.persistSessions()
  }
  private async connect(
    session: Session,
    signal: AbortSignal,
    autoOpen: boolean,
    preferred = this.app.preferences(this.studio.state.settings).port
  ): Promise<void> {
    if (this.state.phase !== 'restarting') this.update({ phase: 'connecting' })
    await this.studio.cli.run(['status', '-s', session.name], { signal, timeout: 45000 })
    const port = await this.tunnel.connect(session.name, preferred, signal)
    signal.throwIfAborted()
    this.update({ phase: 'ready', port, error: undefined })
    this.checkpoint('ready')
    this.log('已就绪，本地端口 ' + port, 'success')
    if (autoOpen) this.open()
  }
  open(): void {
    if (this.state.phase !== 'ready' || !this.state.port) throw Error(this.app.name + ' 尚未就绪。')
    this.studio.hooks.open(`http://127.0.0.1:${this.state.port}/`)
  }
  start(
    autoOpen: boolean,
    mode: 'start' | 'reconnect' | 'restart' | 'continueStart',
    requestedVersion?: string
  ): void {
    const { session: existing } = this.state
    const continuing = mode === 'continueStart'
    const restart = mode === 'restart' || (continuing && !!existing?.mounted)
    if (this.launch || this.stopping || this.studio.state.closing)
      throw Error('请等待当前操作结束。')
    if (mode === 'start' ? existing : !existing) throw Error('请先核对已有实例。')
    if (this.state.listed === false) throw Error('账号中未找到原实例，请刷新核对。')
    if (
      continuing &&
      (this.state.phase !== 'recovery' ||
        !existing ||
        existing.stage === 'stopping' ||
        (existing.mounted && existing.stage !== 'installing'))
    )
      throw Error('当前实例没有待继续的挂载或安装。')
    if (mode === 'reconnect' && !existing?.mounted) throw Error('请先继续挂载云盘。')
    if (restart && isDownloading(this.studio.state, existing))
      throw Error('此实例正在下载，请等待任务结束或取消下载。')
    if (mode === 'reconnect' && this.state.phase !== 'recovery') throw Error('无需重新连接。')
    if (restart && (!existing?.mounted || !['ready', 'recovery'].includes(this.state.phase)))
      throw Error('请先确认应用实例已挂载云盘。')
    const settings = this.studio.state.settings
    const preferred = restart ? this.state.port : undefined
    const ctrl = (this.controller = new AbortController())
    const signal = ctrl.signal
    const { name } = this.app
    if (mode !== 'reconnect') {
      this.disk = undefined
      this.state.warning = undefined
    }
    if (restart) {
      this.update({ phase: 'restarting', port: undefined, stats: undefined, error: undefined })
      if (!continuing) this.checkpoint('restarting')
      this.tunnel.close()
      this.log('正在原实例重启 ' + name + '，保留云盘挂载。')
    } else this.update({ phase: 'checking', error: undefined })
    this.launch = (async () => {
      try {
        if (mode === 'reconnect') {
          if (existing?.stage !== 'installing') this.checkpoint('connecting')
          await this.connect(existing!, signal, autoOpen)
          void this.poll()
          return
        }
        let version =
          existing?.version ?? requestedVersion ?? this.app.preferences(settings).version
        if (version === 'latest' && this.app.latestVersion) {
          this.log('正在查询最新正式版。')
          version = await this.app.latestVersion(signal)
          signal.throwIfAborted()
          this.log('最新正式版为 ' + version + '。')
        }
        // Older sessions may lack a version. Pin it once, just like a new allocation.
        if (existing && !existing.version && version) {
          existing.version = version
          this.studio.persistSessions()
        }
        const current = existing?.mounted
          ? existing
          : await this.studio.allocate(this, signal, settings, version)
        signal.throwIfAborted()
        if (!restart) this.update({ phase: 'installing' })
        this.log('正在准备运行环境。')
        const output = await this.studio.cli.exec(
          current.name,
          { start: this.app.script, timeoutSeconds: this.app.timeoutSeconds },
          this.app.launchOptions(current, settings, restart),
          {
            signal,
            onLine: (line) => {
              if (signal.aborted) return
              const warning = this.app.warning?.(line)
              const output = line.match(/^STUDIO_OUTPUT (.+)$/)?.[1]
              if (line.startsWith('STUDIO_DISK ')) {
                const [, total, free] = line.split(' ')
                this.disk = { disk: +total, diskFree: +free }
              } else if (output && outputPath.test(output)) {
                current.output = output
                this.studio.persistSessions()
              } else if (warning) {
                this.update({ warning: scrub(warning) })
                this.log(warning, 'warning')
              } else if (line === 'STUDIO_STARTING') {
                if (!restart) this.update({ phase: 'starting' })
                this.checkpoint('starting')
              } else if (!line.startsWith('STUDIO_')) this.log(line)
            }
          }
        )
        if (!output.includes('STUDIO_READY')) throw Error('未确认云端服务启动成功。')
        this.checkpoint('connecting')
        await this.connect(current, signal, autoOpen, preferred)
        void this.poll()
      } catch (e) {
        if (!signal.aborted) this.error(e)
        // A failed restart or reconnect must keep the original VM available.
        if (mode === 'start' || signal.aborted) {
          try {
            await this.release()
          } catch (stopError) {
            this.error(stopError)
          }
        }
        this.update({ phase: this.state.session ? 'recovery' : 'idle' })
      }
    })().finally(() => {
      this.launch = undefined
      this.controller = undefined
      this.studio.retire(this)
    })
  }
  async stop(force = false): Promise<void> {
    if (this.stopping) return this.stopping
    if (this.state.listed === false) throw Error('账号中未找到原实例，请刷新核对。')
    if (
      force &&
      (!this.state.session || this.launch || !['ready', 'recovery'].includes(this.state.phase))
    )
      throw Error('请在实例运行中或连接中断时强制停止。')
    if (!force && isDownloading(this.studio.state, this.state.session))
      throw Error('此实例正在下载，请等待任务结束或取消下载。')
    if (this.launch) {
      this.checkpoint('stopping')
      this.controller?.abort()
      await this.launch
      return
    }
    this.update({ error: undefined })
    this.stopping = this.release(force)
      .catch((e) => this.error(e))
      .finally(() => {
        this.stopping = undefined
        this.studio.retire(this)
      })
    await this.stopping
  }
}
