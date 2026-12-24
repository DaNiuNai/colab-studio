import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  hardware,
  type Action,
  type Log,
  type ModelInfo,
  type Session,
  type State,
  type Task,
  type Selection
} from '../shared/types'
import { part, configSchema, type Store } from './storage'
import { Cli, message, scrub } from './cli'
import { Models } from './models'
import { Tunnel, stats } from './tunnel'
import type { Vault } from './vault'

const sessionSchema = z.object({
  name: z.string(),
  gpu: z.enum(hardware),
  since: z.number(),
  folder: z.string().refine(part),
  mounted: z.boolean(),
  version: configSchema.shape.version.optional()
})
const sessions = z.object({
  canvas: sessionSchema.extend({ name: z.string().regex(/^comfy-[0-9a-f]{16}$/) }).optional(),
  cpu: sessionSchema.extend({ name: z.string().regex(/^comfy-dl-[0-9a-f]{16}$/) }).optional()
})
const selection = z.object({
  url: z.string().max(4096),
  version: z.number().int().positive().optional(),
  file: z.number().int().positive().optional(),
  folder: z.string().max(1024),
  name: z.string().max(255),
  sha: z
    .string()
    .regex(/^[a-fA-F0-9]{64}$/)
    .optional()
})
const modelInfo = z.object({
  meta: z
    .object({
      title: z.string(),
      originalName: z.string(),
      versionName: z.string(),
      base: z.string().optional(),
      versionId: z.number().optional(),
      fileId: z.number().optional(),
      words: z.array(z.string()).optional(),
      page: z.string()
    })
    .optional(),
  path: z.string(),
  name: z.string(),
  size: z.number(),
  sha256: z.string(),
  source: z.string(),
  date: z.string()
})
type Role = 'canvas' | 'cpu'
type Hooks = { notify: () => void; open: (url: string) => void; folder: () => void }

export class Studio {
  state: State
  cli: Cli
  models: Models
  tunnel: Tunnel
  private inventory: ModelInfo[]
  private launch?: Promise<void>
  private controller?: AbortController
  private stopping?: Promise<void>
  private consumer?: Promise<void>
  private queueController?: AbortController
  private cancelFile?: { id: string; file: string; session: string }
  private cancelId?: string
  private statsRunning = false
  private logBuffer: Log[] = []
  private flushTimer?: ReturnType<typeof setTimeout>
  private refreshController?: AbortController
  private disk?: Pick<NonNullable<State['stats']>, 'disk' | 'diskFree'>
  constructor(
    private store: Store,
    private vault: Pick<Vault, 'read' | 'set' | 'mode'>,
    cloud: string,
    private hooks: Hooks
  ) {
    const settings = store.settings()
    const owned = sessions.parse(store.read('sessions.json', {}))
    this.inventory = store.read<ModelInfo[]>('models.json', [])
    const queue = store.read<Task[]>('downloads.json', [])
    for (const t of queue)
      if (t.status === 'running') {
        t.status = 'failed'
        t.error = '上次下载中断，请检查后重试。'
      }
    this.logBuffer = store.read<Log[]>('logs/recent.json', []).slice(-400)
    this.state = {
      settings,
      phase: owned.canvas ? 'recovery' : 'idle',
      ...owned,
      refreshing: false,
      queue,
      logs: this.logBuffer,
      queueState: '',
      queuePaused: queue.some((t) => t.status === 'queued'),
      keyMode: vault.mode,
      closing: false,
      home: store.root,
      modelCount: this.inventory.length
    }
    this.cli = new Cli(
      store,
      () => this.state.settings,
      cloud,
      (auth) => {
        if (auth && this.state.closing) {
          this.cli.driveAuth('cancel')
          return
        }
        this.update({ auth })
      },
      hooks.open
    )
    this.models = new Models(
      () => vault.read(),
      () => this.state.settings.proxy
    )
    this.tunnel = new Tunnel(store, this.cli, (text) => {
      if (this.state.phase === 'ready') {
        this.update({
          phase: 'recovery',
          port: undefined,
          stats: undefined,
          error: '连接已断开，实例可能仍在计费。'
        })
        this.log('实例', text, 'error')
      }
    })
    this.persistQueue()
    this.log('系统', 'Colab Studio 已启动。')
  }
  private update(change: Partial<State> = {}): void {
    Object.assign(this.state, change)
    this.hooks.notify()
  }
  private log(area: Log['area'], text: string, level: Log['level'] = 'info'): void {
    this.logBuffer.push({ area, level, text: scrub(text), time: Date.now() })
    if (this.logBuffer.length > 400) this.logBuffer.shift()
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 500)
    this.hooks.notify()
  }
  flush(): void {
    clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    this.store.write('logs/recent.json', this.logBuffer)
  }
  private persistSessions(): void {
    const { canvas, cpu } = this.state
    this.store.write('sessions.json', { canvas, cpu })
    this.update()
  }
  private persistQueue(): void {
    this.store.write('downloads.json', this.state.queue)
    this.update()
  }
  private error(e: unknown, area: Log['area'] = '实例'): void {
    const text = scrub(message(e))
    this.update({ error: text })
    this.log(area, text, 'error')
  }
  async refresh(): Promise<void> {
    if (this.state.refreshing || this.state.closing || this.state.auth) return
    this.update({ refreshing: true })
    try {
      this.refreshController = new AbortController()
      const usage = await this.cli.usage(this.refreshController.signal)
      this.update({ usage, accountError: undefined })
    } catch (e) {
      this.update({ accountError: scrub(message(e)) })
      this.log('系统', message(e), 'warning')
    } finally {
      this.refreshController = undefined
      this.update({ refreshing: false })
    }
  }
  async poll(): Promise<void> {
    if (!this.state.port || this.statsRunning) return
    this.statsRunning = true
    const port = this.state.port
    try {
      const data = await stats(port)
      if (port === this.state.port) this.update({ stats: { ...data, ...this.disk } })
    } catch {
      if (port === this.state.port) this.update({ stats: undefined })
    } finally {
      this.statsRunning = false
    }
  }
  private async syncIndex(session: Session): Promise<void> {
    try {
      const data = await this.cli.exec(session.name, 'index', { project: session.folder })
      if (!data.includes('STUDIO_INDEXED')) throw Error('未能读取云盘索引')
      const items = data
        .split(/\r?\n/)
        .filter((l) => l.startsWith('STUDIO_MODEL '))
        .map((l) => modelInfo.parse(JSON.parse(l.slice(13))))
      this.saveInventory(items)
    } catch {
      this.log('下载', '模型索引同步未完成，将保留上次缓存。', 'warning')
    }
  }
  private saveInventory(items: ModelInfo[]): void {
    this.store.write('models.json', items)
    this.inventory = items
    this.update({ modelCount: items.length })
  }
  private async allocate(role: Role, gpu: Session['gpu'], signal?: AbortSignal): Promise<Session> {
    if (this.state[role]) throw Error('仍有未释放的实例。')
    const usage = await this.cli.usage(signal)
    this.update({ usage, accountError: undefined })
    if (usage.balance <= 0) throw Error('计算单元余额不足，未申请实例。')
    signal?.throwIfAborted()
    if (this.state.closing) throw Error('正在退出。')
    const name = (role === 'canvas' ? 'comfy-' : 'comfy-dl-') + randomBytes(8).toString('hex')
    const session = {
      name,
      gpu,
      since: Date.now(),
      folder: this.state.settings.driveFolder,
      version: role === 'canvas' ? this.state.settings.version : undefined,
      mounted: false
    }
    this.state[role] = session
    this.persistSessions()
    this.update(role === 'canvas' ? { phase: 'creating' } : { queueState: '创建 CPU 实例' })
    this.log('实例', `正在申请 ${gpu} · ${name}`)
    // Finish allocation before acting on cancellation, so a late assignment cannot be orphaned.
    await this.cli.run(['new', '-s', name, ...(gpu === 'CPU' ? [] : ['--gpu', gpu])], {
      timeout: 240000
    })
    signal?.throwIfAborted()
    if (this.state.closing) throw Error('正在退出。')
    this.update(role === 'canvas' ? { phase: 'mounting' } : { queueState: '挂载云盘' })
    this.log('实例', '正在挂载 Google Drive，请留意浏览器授权。')
    await this.cli.run(['drivemount', '-s', name], { timeout: 660000, signal })
    session.mounted = true
    this.persistSessions()
    signal?.throwIfAborted()
    await this.syncIndex(session)
    return session
  }
  private async release(role: Role): Promise<void> {
    const session = this.state[role]
    if (!session) return
    const { name, mounted } = session
    if (role === 'canvas') {
      this.tunnel.close()
      this.update({ phase: 'stopping', port: undefined, stats: undefined, nodeWarning: undefined })
    }
    this.log('实例', '正在释放 ' + name)
    if (mounted) {
      try {
        await this.cli.exec(name, 'stop', {})
      } catch {
        this.log('实例', '云盘同步未确认，请检查云盘文件。仍将释放实例。', 'warning')
      }
    }
    try {
      await this.cli.run(['stop', '-s', name], { allowMissing: true })
    } catch (e) {
      if (role === 'canvas') this.update({ phase: 'recovery' })
      throw Error(`未确认 ${name} 已释放，可能仍在计费。${message(e)}`, { cause: e })
    }
    delete this.state[role]
    if (role === 'canvas') this.state.phase = 'idle'
    this.persistSessions()
    this.log('实例', '已释放 ' + name, 'success')
    if (!this.state.closing) void this.refresh()
  }
  private async connect(
    session: Session,
    signal: AbortSignal,
    autoOpen: boolean,
    preferred = this.state.settings.port
  ): Promise<void> {
    if (this.state.phase !== 'restarting') this.update({ phase: 'connecting' })
    await this.cli.run(['status', '-s', session.name], { signal, timeout: 45000 })
    const port = await this.tunnel.connect(session.name, preferred, signal)
    signal.throwIfAborted()
    this.update({ phase: 'ready', port, error: undefined })
    this.log('实例', 'ComfyUI 已就绪，本地端口 ' + port, 'success')
    void this.poll()
    void this.refresh()
    if (autoOpen) this.openCanvas()
  }
  private openCanvas(): void {
    if (this.state.phase !== 'ready' || !this.state.port) throw Error('画布尚未就绪。')
    this.hooks.open(`http://127.0.0.1:${this.state.port}/`)
  }
  private start(
    gpu: Session['gpu'],
    autoOpen: boolean,
    mode: 'start' | 'reconnect' | 'restart' = 'start'
  ): void {
    const restart = mode === 'restart'
    const existing = this.state.canvas
    if (
      this.launch ||
      this.stopping ||
      this.state.closing ||
      (!restart && this.state.refreshing) ||
      this.consumer
    )
      throw Error('请等待当前操作结束。')
    if (mode === 'start' ? existing : !existing) throw Error('请先核对已有实例。')
    if (mode === 'reconnect' && this.state.phase !== 'recovery') throw Error('无需重新连接。')
    if (restart && (!existing?.mounted || !['ready', 'recovery'].includes(this.state.phase)))
      throw Error('请先确认画布实例已挂载云盘。')
    const { customNodes, manager, restoreDeps, disablePartnerNodes } = this.state.settings
    const preferred = restart ? this.state.port : undefined
    const ctrl = (this.controller = new AbortController())
    const signal = ctrl.signal
    if (mode !== 'reconnect') {
      this.disk = undefined
      this.state.nodeWarning = undefined
    }
    if (restart) {
      this.update({ phase: 'restarting', port: undefined, stats: undefined, error: undefined })
      this.tunnel.close()
      this.log('ComfyUI', '正在原实例重启 ComfyUI，保留云盘挂载。')
    } else this.update({ phase: 'checking', error: undefined })
    this.launch = (async () => {
      try {
        if (mode === 'reconnect') {
          await this.connect(existing!, signal, autoOpen)
          return
        }
        const current = existing ?? (await this.allocate('canvas', gpu, signal))
        signal.throwIfAborted()
        if (!restart) this.update({ phase: 'installing' })
        this.log('ComfyUI', '正在准备运行环境。')
        const output = await this.cli.exec(
          current.name,
          'start',
          {
            gpu: current.gpu,
            project: current.folder,
            version: current.version ?? this.state.settings.version,
            restart,
            custom_nodes: customNodes,
            manager: customNodes && manager,
            restore_deps: customNodes && restoreDeps,
            disable_partner_nodes: disablePartnerNodes
          },
          {
            signal,
            onLine: (line) => {
              if (line.startsWith('STUDIO_DISK ')) {
                const [, total, free] = line.split(' ')
                this.disk = { disk: +total, diskFree: +free }
              } else if (line.startsWith('STUDIO_NODE_WARNING ')) {
                const warning = scrub(line.slice('STUDIO_NODE_WARNING '.length))
                this.update({ nodeWarning: warning })
                this.log('ComfyUI', warning, 'warning')
              } else if (line.includes('STUDIO_STARTING')) {
                if (!restart) this.update({ phase: 'starting' })
              } else if (!line.startsWith('STUDIO_')) this.log('ComfyUI', line)
            }
          }
        )
        if (!output.includes('STUDIO_READY')) throw Error('未确认云端服务启动成功。')
        await this.connect(current, signal, autoOpen, preferred)
      } catch (e) {
        if (!signal.aborted) this.error(e)
        // Only a new allocation or an explicit stop/quit may release a VM.
        if (mode === 'start' || signal.aborted) {
          try {
            await this.release('canvas')
          } catch (stopError) {
            this.error(stopError)
          }
        }
        this.update({ phase: this.state.canvas ? 'recovery' : 'idle' })
      }
    })().finally(() => {
      this.launch = undefined
      this.controller = undefined
      this.pump()
    })
  }
  private async stop(): Promise<void> {
    if (this.stopping) return this.stopping
    if (this.consumer && this.state.canvas && !this.state.cpu)
      throw Error('画布正在下载，请等待任务结束或取消下载。')
    if (this.launch) {
      this.controller?.abort()
      await this.launch
      return
    }
    this.update({ error: undefined })
    this.stopping = this.release('canvas')
      .catch((e) => this.error(e))
      .finally(() => {
        this.stopping = undefined
        this.pump()
      })
    await this.stopping
  }
  private async enqueue(input: Selection): Promise<void> {
    const item = await this.models.prepare(selection.parse(input))
    if (this.state.closing) throw Error('正在退出。')
    if (
      this.state.queue.some(
        (t) =>
          t.folder === item.folder &&
          t.name === item.name &&
          ['queued', 'running'].includes(t.status)
      )
    )
      throw Error('队列已有相同保存路径。')
    this.state.queue.push({
      ...item,
      project: this.state.settings.driveFolder,
      created: Date.now(),
      id: randomUUID(),
      status: 'queued',
      received: 0
    })
    this.persistQueue()
    this.log('下载', '加入队列 · ' + item.name)
    this.pump()
  }
  private pump(): void {
    if (
      this.consumer ||
      this.launch ||
      this.stopping ||
      this.state.queuePaused ||
      this.state.closing ||
      !this.state.queue.some((t) => t.status === 'queued')
    )
      return
    this.queueController = new AbortController()
    this.consumer = this.consume()
      .catch((e) => {
        this.state.queuePaused = true
        this.error(e, '下载')
      })
      .finally(() => {
        this.consumer = undefined
        this.queueController = undefined
        this.update({ queueState: '' })
        this.pump()
      })
  }
  private async consume(): Promise<void> {
    const s = this.state
    const shared = s.settings.reuse && s.canvas
    if (s.cpu) throw Error('先释放上次的下载实例，再继续队列。')
    if (shared && s.phase !== 'ready') throw Error('画布尚未就绪，请先重连或停止画布。')
    this.update({ queueState: shared ? '复用画布实例' : '检查余额', error: undefined })
    try {
      const session = shared || (await this.allocate('cpu', 'CPU', this.queueController?.signal))
      while (!s.queuePaused && !s.closing) {
        const task = s.queue.find((t) => t.status === 'queued')
        if (!task) break
        if (shared && s.phase !== 'ready') throw Error('画布连接已中断，队列已暂停。')
        if (session.folder !== task.project)
          throw Error('任务的云盘目录与当前设置不一致，请检查后重试。')
        task.status = 'running'
        task.received = 0
        task.error = undefined
        this.update({ queueState: shared ? '复用画布实例' : '独立 CPU 实例' })
        this.persistQueue()
        try {
          await this.transfer(session, task)
        } catch (e) {
          task.status = this.cancelId === task.id ? 'cancelled' : 'failed'
          task.error = task.status === 'failed' ? scrub(message(e)) : undefined
          this.log(
            '下载',
            task.name + ' · ' + (task.error || '已取消'),
            task.error ? 'error' : 'warning'
          )
        } finally {
          task.rate = 0
          this.cancelFile = undefined
          this.cancelId = undefined
          this.persistQueue()
        }
      }
    } finally {
      if (!shared && s.cpu) {
        this.update({ queueState: '正在同步并释放 CPU' })
        await this.release('cpu')
      }
    }
  }
  private async transfer(session: Session, t: Task): Promise<void> {
    const name = session.name
    const ticket = 'content/studio-' + randomUUID()
    const cancel = ticket + '-cancel'
    const link = await this.models.resolve(t)
    if (this.cancelId === t.id) throw Error('已取消')
    this.log('下载', '开始下载 ' + t.folder + '/' + t.name)
    let time = Date.now(),
      received = 0
    try {
      await this.cli.upload(name, ticket, link)
      this.cancelFile = { id: t.id, file: cancel, session: name }
      if (this.cancelId === t.id) throw Error('已取消')
      const output = await this.cli.exec(
        name,
        'download',
        {
          ticket: '/' + ticket,
          cancel: '/' + cancel,
          project: t.project,
          folder: t.folder,
          name: t.name,
          sha: t.sha || null,
          source: t.source,
          meta: t.meta
        },
        {
          onLine: (line) => {
            const match = line.match(/^STUDIO_PROGRESS (\d+) (\d+)/)
            if (!match) return
            const now = Date.now()
            t.rate = ((+match[1] - received) * 1000) / Math.max(1, now - time)
            time = now
            received = t.received = +match[1]
            t.bytes = +match[2] || t.bytes
            this.update()
          }
        }
      )
      const line = output.split(/\r?\n/).find((x) => x.startsWith('STUDIO_RESULT '))
      if (!line) throw Error('未确认云盘写入，请核对目标文件。')
      const raw = JSON.parse(line.slice(14)),
        info = modelInfo.parse(raw)
      if (info.path !== t.folder + '/' + t.name || !info.size || (t.sha && info.sha256 !== t.sha))
        throw Error('文件校验失败，请检查云盘。')
      t.status = 'done'
      t.bytes = t.received = info.size
      t.result = raw.skipped ? '已存在，跳过' : '已保存'
      this.saveInventory([...this.inventory.filter((x) => x.path !== info.path), info])
      this.log('下载', t.result + ' · ' + info.path, 'success')
    } catch (e) {
      await this.cli.run(['rm', '-s', name, ticket], { timeout: 15000 }).catch(() => {})
      throw e
    }
  }
  private async cancel(id: string): Promise<void> {
    const t = this.state.queue.find((x) => x.id === id)
    if (t?.status === 'queued') t.status = 'cancelled'
    else if (t?.status === 'running') {
      this.cancelId = id
      if (this.cancelFile?.id === id)
        await this.cli.upload(this.cancelFile.session, this.cancelFile.file, 'cancel')
      this.log('下载', '正在请求取消 ' + t.name)
    }
    this.persistQueue()
  }
  get busy(): boolean {
    return !!(this.state.canvas || this.state.cpu || this.consumer || this.launch || this.stopping)
  }
  async shutdown(): Promise<boolean> {
    this.update({ closing: true, queuePaused: true })
    if (this.state.auth) this.cli.driveAuth('cancel')
    this.queueController?.abort()
    this.refreshController?.abort()
    this.controller?.abort()
    const t = this.state.queue.find((x) => x.status === 'running')
    if (t) await this.cancel(t.id).catch(() => {})
    await this.consumer
    await this.launch
    await this.stopping
    for (const role of ['cpu', 'canvas'] as const) {
      if (this.state[role])
        try {
          await this.release(role)
        } catch (e) {
          this.error(e)
        }
    }
    this.flush()
    if (this.state.cpu || this.state.canvas) {
      this.update({ closing: false })
      return false
    }
    return true
  }
  async action(a: Action): Promise<void> {
    if (this.state.closing) throw Error('正在退出。')
    switch (a.type) {
      case 'refresh':
        return this.refresh()
      case 'start':
        return this.start(z.enum(hardware).parse(a.gpu), !!a.autoOpen)
      case 'reconnect':
        return this.start(this.state.canvas?.gpu || 'CPU', true, 'reconnect')
      case 'restart':
        return this.start(this.state.canvas?.gpu || 'CPU', false, 'restart')
      case 'stop':
        return this.stop()
      case 'open':
        return this.openCanvas()
      case 'openFolder':
        return this.hooks.folder()
      case 'retryStop':
        if (this.consumer) throw Error('下载进行中。')
        await this.release('cpu')
        this.update({ error: undefined })
        return
      case 'authOpen':
        return this.cli.driveAuth('open')
      case 'authCancel':
        return this.cli.driveAuth('cancel')
      case 'authReply':
        return this.cli.driveAuth('confirm')
      case 'enqueue':
        return this.enqueue(a.selection)
      case 'pause':
        this.update({ queuePaused: true })
        break
      case 'resume':
        this.update({ queuePaused: false })
        this.pump()
        break
      case 'cancel':
        return this.cancel(a.id)
      case 'retry': {
        const t = this.state.queue.find((x) => x.id === a.id)
        if (t && ['failed', 'cancelled'].includes(t.status)) {
          if (
            this.state.queue.some(
              (other) =>
                other !== t &&
                other.folder === t.folder &&
                other.name === t.name &&
                ['queued', 'running'].includes(other.status)
            )
          )
            throw Error('队列已有相同保存路径。')
          if (t.project !== this.state.settings.driveFolder)
            throw Error('原任务属于其他云盘目录，请重新添加。')
          t.status = 'queued'
          t.received = 0
          t.error = undefined
          this.persistQueue()
          this.pump()
        }
        break
      }
      case 'clearCompleted':
        this.state.queue = this.state.queue.filter((t) => t.status !== 'done')
        this.persistQueue()
        break
      case 'remove':
        this.state.queue = this.state.queue.filter((t) => t.id !== a.id || t.status === 'running')
        this.persistQueue()
        break
      case 'clearLogs':
        this.logBuffer.length = 0
        this.flush()
        this.update()
        break
      case 'settings': {
        const result = configSchema.safeParse(a.settings)
        if (!result.success) throw Error('请检查端口、版本号、目录或代理格式。')
        const next = result.data
        const current = this.state.settings
        if (
          (this.busy || this.state.queue.some((t) => t.status === 'queued')) &&
          (current.driveFolder !== next.driveFolder || current.cli !== next.cli)
        )
          throw Error('请先结束所有任务和实例，再更改 CLI 路径或云盘目录。')
        if (a.key !== undefined) await this.vault.set(a.key)
        this.store.write('settings.json', next)
        if (current.driveFolder !== next.driveFolder) this.saveInventory([])
        this.update({ settings: next, keyMode: this.vault.mode })
        this.log('系统', '偏好设置已保存。', 'success')
        break
      }
      default:
        throw Error('不支持的操作。')
    }
  }
}
