import { randomUUID } from 'node:crypto'
import { downloadStages, type Task } from '../shared/types'
import type { Cli } from './cli'
import type { Models } from './models'

const idleMs = 180_000
const cancelMs = 10_000

export class DownloadCancelled extends Error {}
export class DownloadUnconfirmed extends Error {}

// One attempt owns its ticket, timers and signal, even when the same task is retried.
export class DownloadTransfer {
  private readonly controller = new AbortController()
  private readonly ticket = 'content/studio-' + randomUUID()
  private readonly marker = this.ticket + '-cancel'
  private timer?: ReturnType<typeof setTimeout>
  private executing = false
  private timedOut?: string
  private stopping?: Promise<string>

  constructor(
    readonly instance: string,
    readonly task: Task,
    private cli: Cli,
    private models: Models,
    private notify: () => void
  ) {}

  private progress(stage: NonNullable<Task['stage']>, received = 0, total = 0): void {
    const t = this.task
    if (this.controller.signal.aborted || t.stage === 'cancelling') return
    if (stage === t.stage && received <= t.received) return
    const now = Date.now()
    const elapsed = now - (t.lastProgress ?? now)
    t.rate = elapsed >= 200 && stage === t.stage ? ((received - t.received) * 1000) / elapsed : 0
    t.lastProgress = now
    t.received = received
    t.bytes = total || t.bytes
    t.stage = stage
    clearTimeout(this.timer)
    this.timer = setTimeout(() => {
      this.timedOut = downloadStages[stage] + '时连续 3 分钟无进展。'
      this.cancel()
    }, idleMs)
    this.notify()
  }

  private cancelling(): void {
    this.task.stage = 'cancelling'
    this.task.lastProgress = Date.now()
    this.task.rate = 0
    clearTimeout(this.timer)
    this.notify()
  }

  forceStop(stopping: Promise<string>): void {
    if (this.executing) this.stopping = stopping
    this.cancelling()
    this.controller.abort(new DownloadCancelled())
  }

  cancel(): void {
    const { signal } = this.controller
    if (signal.aborted) return
    if (!this.executing) {
      this.controller.abort(new DownloadCancelled())
      return
    }
    if (this.task.stage === 'cancelling') return
    this.cancelling()
    this.timer = setTimeout(() => this.controller.abort(), cancelMs)
    // The contents API can deliver the marker while the kernel is busy. Never wait on it
    // to release the VM or to start the cancellation deadline.
    void this.cli
      .upload(this.instance, this.marker, 'cancel', { signal, timeout: cancelMs })
      .catch((error) => this.controller.abort(error))
  }

  async run(): Promise<string> {
    const { signal } = this.controller
    const interrupted = new Promise<never>((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
    try {
      const output = await Promise.race([this.execute(), interrupted])
      signal.throwIfAborted()
      if (/^STUDIO_CANCELLED\s*$/m.test(output)) throw new DownloadCancelled()
      return output
    } catch (e) {
      const cause = signal.aborted ? signal.reason : e
      if (cause instanceof DownloadCancelled) {
        // Killing the local CLI alone does not stop a script already running on the VM.
        if (this.stopping) {
          try {
            await this.stopping
          } catch (stopError) {
            throw new DownloadUnconfirmed('未确认实例已释放，云端下载可能仍在运行。', {
              cause: stopError
            })
          }
        }
        if (this.timedOut) throw Error(this.timedOut + '下载已中止。', { cause: e })
        throw cause
      }
      if (this.task.stage === 'cancelling')
        throw new DownloadUnconfirmed(
          (this.timedOut || '') +
            '云端未确认取消，文件可能仍在写入。请检查云盘，必要时在工作台强制停止实例。',
          { cause: e }
        )
      throw e
    } finally {
      clearTimeout(this.timer)
      this.controller.abort()
    }
  }

  private async execute(): Promise<string> {
    const { task: t, instance, ticket } = this
    const { signal } = this.controller
    this.progress('resolving')
    const link = await this.models.resolve(t, signal)
    signal.throwIfAborted()
    this.progress('uploading')
    try {
      await this.cli.upload(instance, ticket, link, { signal })
      signal.throwIfAborted()
      this.executing = true
      this.progress('waiting')
      return await this.cli.exec(
        instance,
        'download',
        {
          ticket: '/' + ticket,
          cancel: '/' + this.marker,
          project: t.project,
          destination: t.destination ?? 'model',
          folder: t.folder,
          name: t.name,
          sha: t.sha || null,
          source: t.source,
          meta: t.meta
        },
        {
          signal,
          onLine: (line) => {
            if (line === 'STUDIO_CHECKING') this.progress('checking')
            if (line === 'STUDIO_CONNECTING') this.progress('connecting')
            if (line === 'STUDIO_SAVING') this.progress('saving', t.received)
            const match = line.match(/^STUDIO_(PROGRESS|VERIFY) (\d+) (\d+)$/)
            if (match)
              this.progress(match[1] === 'VERIFY' ? 'verifying' : 'receiving', +match[2], +match[3])
          }
        }
      )
    } catch (e) {
      if (!this.stopping)
        void this.cli.run(['rm', '-s', instance, ticket], { timeout: 15000 }).catch(() => {})
      throw e
    }
  }
}
