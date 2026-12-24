import { randomBytes, randomUUID } from 'node:crypto'
import { z } from 'zod'
import {
  hardware,
  downloadPath,
  downloadTargets,
  type Action,
  type Log,
  type ModelInfo,
  type Session,
  type State,
  type Task,
  type Selection
} from '../shared/types'
import { configSchema, labelSchema, type Store } from './storage'
import { Cli, message, scrub } from './cli'
import { Models } from './models'
import { applications, type Application } from './apps'
import { AppRuntime } from './runtime'
import type { Vault } from './vault'

const selection = z.object({
  destination: z.enum(['model', 'file']).default('model'),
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
type Hooks = { notify: () => void; open: (url: string) => void; folder: () => void }

export class Studio {
  state: State
  cli: Cli
  models: Models
  readonly runtimes: Record<string, AppRuntime> = {}
  private allocating?: Promise<Session>
  private inventory: ModelInfo[]
  private consumer?: Promise<void>
  private legacyStop?: Promise<void>
  private cancelFile?: { id: string; file: string; session: string }
  private cancelId?: string
  private logBuffer: Log[] = []
  private flushTimer?: ReturnType<typeof setTimeout>
  private refreshController?: AbortController
  private refreshPending = false
  constructor(
    readonly store: Store,
    private vault: Pick<Vault, 'read' | 'set' | 'mode'>,
    cloud: string,
    readonly hooks: Hooks,
    private readonly definitions: Record<string, Application> = applications
  ) {
    const settings = store.settings()
    const { owned, cpu } = store.sessions(definitions)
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
    for (const { appId, label, session } of owned) {
      const { name: id, gpu } = session
      this.runtimes[id] = new AppRuntime(
        this,
        definitions[appId],
        { id, appId, gpu, label },
        session
      )
    }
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
      instances: Object.fromEntries(
        Object.entries(this.runtimes).map(([id, runtime]) => [id, runtime.state])
      ),
      cpu,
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
    this.models = new Models(
      () => vault.read(),
      () => this.state.settings.proxy
    )
    this.persistQueue()
    this.log('系统', 'Colab Studio 已启动。')
  }
  update(change: Partial<State> = {}): void {
    Object.assign(this.state, change)
    this.hooks.notify()
  }
  log(area: Log['area'], text: string, level: Log['level'] = 'info', instance?: string): void {
    this.logBuffer.push({ area, instance, level, text: scrub(text), time: Date.now() })
    if (this.logBuffer.length > 400) this.logBuffer.shift()
    if (!this.flushTimer) this.flushTimer = setTimeout(() => this.flush(), 500)
    this.hooks.notify()
  }
  flush(): void {
    clearTimeout(this.flushTimer)
    this.flushTimer = undefined
    this.store.write('logs/recent.json', this.logBuffer)
  }
  persistSessions(): void {
    const instances = Object.values(this.state.instances).flatMap(({ appId, label, session }) =>
      session ? [{ appId, label, session }] : []
    )
    this.store.write('sessions.json', {
      instances: instances.length ? instances : undefined,
      cpu: this.state.cpu
    })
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
    if (this.state.closing || this.state.auth) return
    if (this.state.refreshing) {
      this.refreshPending = true
      return
    }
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
      if (this.refreshPending) {
        this.refreshPending = false
        void this.refresh()
      }
    }
  }
  async poll(): Promise<void> {
    await Promise.all(Object.values(this.runtimes).map((runtime) => runtime.poll()))
  }
  private async syncIndex(session: Session): Promise<void> {
    const before = this.inventory
    try {
      const data = await this.cli.exec(session.name, 'index', { project: session.folder })
      if (!data.includes('STUDIO_INDEXED')) throw Error('未能读取云盘索引')
      const items = data
        .split(/\r?\n/)
        .filter((l) => l.startsWith('STUDIO_MODEL '))
        .map((l) => modelInfo.parse(JSON.parse(l.slice(13))))
      // A transfer on another VM may have completed while this mount was being indexed.
      if (before === this.inventory) this.saveInventory(items)
      else {
        const merged = new Map(items.map((item) => [item.path, item]))
        const old = new Set(before)
        for (const item of this.inventory) if (!old.has(item)) merged.set(item.path, item)
        this.saveInventory([...merged.values()])
      }
    } catch {
      this.log('下载', '模型索引同步未完成，将保留上次缓存。', 'warning', session.name)
    }
  }
  private saveInventory(items: ModelInfo[]): void {
    this.store.write('models.json', items)
    this.inventory = items
    this.update({ modelCount: items.length })
  }
  // The CLI has one interactive Drive prompt. Queue allocations, not running services.
  async allocate(
    runtime: AppRuntime,
    gpu: Session['gpu'],
    signal: AbortSignal,
    settings = this.state.settings
  ): Promise<Session> {
    if (this.allocating) {
      runtime.state.phase = 'waiting'
      this.update()
    }
    while (this.allocating) {
      signal.throwIfAborted()
      const pending = this.allocating
      await new Promise<void>((resolve) => {
        const done = (): void => {
          signal.removeEventListener('abort', done)
          resolve()
        }
        signal.addEventListener('abort', done, { once: true })
        pending.then(done, done)
      })
    }
    signal.throwIfAborted()
    runtime.state.phase = 'checking'
    this.update()
    this.allocating = this.createSession(runtime, gpu, signal, settings)
    try {
      return await this.allocating
    } finally {
      this.allocating = undefined
    }
  }
  private async createSession(
    runtime: AppRuntime,
    gpu: Session['gpu'],
    signal: AbortSignal,
    settings: State['settings']
  ): Promise<Session> {
    if (runtime.state.session) throw Error('仍有未释放的实例。')
    const usage = await this.cli.usage(signal)
    this.update({ usage, accountError: undefined })
    if (usage.balance <= 0) throw Error('计算单元余额不足，未申请实例。')
    signal.throwIfAborted()
    if (this.state.closing) throw Error('正在退出。')
    const { id: name } = runtime.state
    const version = runtime.app.preferences(settings).version
    const session: Session = {
      name,
      gpu,
      since: Date.now(),
      folder: settings.driveFolder,
      ...(version !== undefined && { version }),
      mounted: false
    }
    runtime.state.session = session
    runtime.state.phase = 'creating'
    this.persistSessions()
    this.log('实例', `正在申请 ${gpu} · ${name}`, 'info', name)
    // Finish allocation before acting on cancellation, so a late assignment cannot be orphaned.
    await this.cli.run(['new', '-s', name, ...(gpu === 'CPU' ? [] : ['--gpu', gpu])], {
      timeout: 240000
    })
    signal.throwIfAborted()
    if (this.state.closing) throw Error('正在退出。')
    runtime.state.phase = 'mounting'
    this.log('实例', '正在挂载 Google Drive，请留意浏览器授权。', 'info', name)
    await this.cli.run(['drivemount', '-s', name], { timeout: 660000, signal })
    session.mounted = true
    this.persistSessions()
    signal.throwIfAborted()
    await this.syncIndex(session)
    return session
  }
  async release(session: Session): Promise<void> {
    const { name, mounted } = session
    this.log('实例', '正在释放 ' + name, 'info', name)
    if (mounted) {
      try {
        await this.cli.exec(name, 'stop', {})
      } catch {
        this.log('实例', '云盘同步未确认，请检查云盘文件。仍将释放实例。', 'warning', name)
      }
    }
    try {
      await this.cli.run(['stop', '-s', name], { allowMissing: true })
    } catch (e) {
      throw Error(`未确认 ${name} 已释放，可能仍在计费。${message(e)}`, { cause: e })
    }
    this.log('实例', '已释放 ' + name, 'success', name)
    if (!this.state.closing) void this.refresh()
  }
  // Old versions could leave behind a dedicated download VM. Only allow its release.
  private async releaseCpu(): Promise<void> {
    if (!this.state.cpu) return
    this.legacyStop ??= this.release(this.state.cpu)
      .then(() => {
        this.state.cpu = undefined
        this.persistSessions()
      })
      .finally(() => {
        this.legacyStop = undefined
      })
    return this.legacyStop
  }
  private downloadSession(instance?: string): Session {
    const target = downloadTargets(this.state).find(({ session }) => session.name === instance)
    if (!target) throw Error('请先在工作台启动或重连应用，再选择已就绪的下载实例。')
    return target.session
  }
  private async enqueue(input: Selection, instance: string): Promise<void> {
    this.downloadSession(instance)
    const item = await this.models.prepare(selection.parse(input))
    this.downloadSession(instance)
    if (this.state.closing) throw Error('正在退出。')
    if (
      this.state.queue.some(
        (t) => downloadPath(t) === downloadPath(item) && ['queued', 'running'].includes(t.status)
      )
    )
      throw Error('队列已有相同保存路径。')
    this.state.queue.push({
      ...item,
      instance,
      project: this.state.settings.driveFolder,
      created: Date.now(),
      id: randomUUID(),
      status: 'queued',
      received: 0
    })
    this.persistQueue()
    this.log('下载', '加入队列 · ' + item.name, 'info', instance)
    this.pump()
  }
  private pump(): void {
    if (
      this.consumer ||
      this.state.queuePaused ||
      this.state.closing ||
      !this.state.queue.some((t) => t.status === 'queued')
    )
      return
    this.consumer = this.consume()
      .catch((e) => {
        this.state.queuePaused = true
        this.error(e, '下载')
      })
      .finally(() => {
        this.consumer = undefined
        this.update({ queueState: '' })
        this.pump()
      })
  }
  private async consume(): Promise<void> {
    const s = this.state
    this.update({ error: undefined })
    while (!s.queuePaused && !s.closing) {
      const task = s.queue.find((t) => t.status === 'queued')
      if (!task) break
      const session = this.downloadSession(task.instance)
      if (session.folder !== task.project)
        throw Error('任务的云盘目录与当前设置不一致，请检查后重试。')
      task.status = 'running'
      task.received = 0
      task.error = undefined
      this.update({ queueState: '正在使用 ' + session.gpu + ' · ' + session.name })
      this.persistQueue()
      try {
        await this.transfer(session, task)
      } catch (e) {
        task.status = this.cancelId === task.id ? 'cancelled' : 'failed'
        task.error = task.status === 'failed' ? scrub(message(e)) : undefined
        this.log(
          '下载',
          task.name + ' · ' + (task.error || '已取消'),
          task.error ? 'error' : 'warning',
          task.instance
        )
      } finally {
        task.rate = 0
        this.cancelFile = undefined
        this.cancelId = undefined
        this.persistQueue()
      }
    }
  }
  private async transfer(session: Session, t: Task): Promise<void> {
    const name = session.name
    const ticket = 'content/studio-' + randomUUID()
    const cancel = ticket + '-cancel'
    const link = await this.models.resolve(t)
    if (this.cancelId === t.id) throw Error('已取消')
    this.log('下载', '开始下载 ' + downloadPath(t), 'info', name)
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
          destination: t.destination ?? 'model',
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
      if (
        info.path !== [t.folder, t.name].filter(Boolean).join('/') ||
        !info.size ||
        (t.sha && info.sha256 !== t.sha)
      )
        throw Error('文件校验失败，请检查云盘。')
      t.status = 'done'
      t.bytes = t.received = info.size
      t.result = raw.skipped ? '已存在，跳过' : '已保存'
      if (t.destination !== 'file')
        this.saveInventory([...this.inventory.filter((x) => x.path !== info.path), info])
      this.log('下载', t.result + ' · ' + downloadPath(t), 'success', name)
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
      this.log('下载', '正在请求取消 ' + t.name, 'info', t.instance)
    }
    this.persistQueue()
  }
  get busy(): boolean {
    return !!(this.state.cpu || this.consumer || Object.values(this.runtimes).some((r) => r.busy))
  }
  async shutdown(): Promise<boolean> {
    this.update({ closing: true, queuePaused: true })
    if (this.state.auth) this.cli.driveAuth('cancel')
    this.refreshController?.abort()
    const t = this.state.queue.find((x) => x.status === 'running')
    if (t) await this.cancel(t.id).catch(() => {})
    await this.consumer
    await Promise.all(Object.values(this.runtimes).map((runtime) => runtime.stop()))
    try {
      await this.releaseCpu()
    } catch (e) {
      this.error(e, '下载')
    }
    this.flush()
    if (this.busy) {
      this.update({ closing: false })
      return false
    }
    return true
  }
  private start({ appId, gpu, autoOpen, label }: Extract<Action, { type: 'start' }>): void {
    if (typeof appId !== 'string' || !Object.hasOwn(this.definitions, appId))
      throw Error('应用未注册。')
    const app = this.definitions[appId]
    const parsed = labelSchema.safeParse(label)
    if (!parsed.success) throw Error('实例名称最多 32 个字符，不能包含控制字符。')
    const id = app.sessionPrefix + '-' + randomBytes(8).toString('hex')
    const runtime = new AppRuntime(this, app, {
      id,
      appId,
      gpu: z.enum(hardware).parse(gpu),
      label: parsed.data || undefined
    })
    this.runtimes[id] = runtime
    this.state.instances[id] = runtime.state
    runtime.start(!!autoOpen)
  }
  retire(runtime: AppRuntime): void {
    // A failed launch stays visible until dismissed. Never forget an unreleased VM.
    if (runtime.busy || runtime.state.error) return
    const { id } = runtime.state
    delete this.runtimes[id]
    delete this.state.instances[id]
    this.update()
  }
  private runtime(id: string): AppRuntime {
    if (typeof id !== 'string' || !Object.hasOwn(this.runtimes, id))
      throw Error('实例已释放或不存在。')
    return this.runtimes[id]
  }
  async action(a: Action): Promise<void> {
    if (this.state.closing) throw Error('正在退出。')
    switch (a.type) {
      case 'refresh':
        return this.refresh()
      case 'start':
        return this.start(a)
      case 'reconnect':
      case 'restart': {
        const runtime = this.runtime(a.instance)
        return runtime.start(a.type === 'reconnect', a.type)
      }
      case 'stop':
        return this.runtime(a.instance).stop()
      case 'open':
        return this.runtime(a.instance).open()
      case 'openFolder':
        return this.hooks.folder()
      case 'retryStop':
        await this.releaseCpu()
        this.update({ error: undefined })
        return
      case 'authOpen':
        return this.cli.driveAuth('open')
      case 'authCancel':
        return this.cli.driveAuth('cancel')
      case 'authReply':
        return this.cli.driveAuth('confirm')
      case 'enqueue':
        return this.enqueue(a.selection, a.instance)
      case 'assign': {
        const task = this.state.queue.find((t) => t.id === a.id)
        if (!task || task.status === 'running' || task.status === 'done')
          throw Error('当前任务无法更换实例。')
        task.instance = this.downloadSession(a.instance).name
        this.state.error = undefined
        this.persistQueue()
        break
      }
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
                downloadPath(other) === downloadPath(t) &&
                ['queued', 'running'].includes(other.status)
            )
          )
            throw Error('队列已有相同保存路径。')
          if (t.project !== this.state.settings.driveFolder)
            throw Error('原任务属于其他云盘目录，请重新添加。')
          this.downloadSession(t.instance)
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
