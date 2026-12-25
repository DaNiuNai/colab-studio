import { useEffect, useState, type ReactNode } from 'react'
import * as Dialog from '@radix-ui/react-dialog'
import {
  AlertCircle,
  Check,
  FileBox,
  LoaderCircle,
  X,
  RotateCcw,
  Trash2,
  Folder
} from 'lucide-react'
import {
  downloadPath,
  downloadStages,
  type Action,
  type State,
  type Task
} from '../../../shared/types'

export type Run = (action: Action) => Promise<boolean>
export interface Props {
  state: State
  run: Run
}
export function formatBytes(n?: number) {
  if (!n) return '—'
  return n >= 1e9
    ? (n / 1e9).toFixed(2) + ' GB'
    : n >= 1e6
      ? (n / 1e6).toFixed(1) + ' MB'
      : Math.ceil(n / 1024) + ' KB'
}
export function duration(s: number) {
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, Math.floor(s) % 60]
    .map((x) => String(Math.max(x, 0)).padStart(2, '0'))
    .join(':')
}
function useNow() {
  const [now, tick] = useState(Date.now)
  useEffect(() => {
    const id = setInterval(() => tick(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])
  return now
}
export function Clock({ since }: { since: number }) {
  return <>{duration((useNow() - since) / 1000)}</>
}
function TransferStatus({ t }: { t: Task }) {
  const now = useNow()
  const seconds = Math.max(0, Math.floor((now - (t.lastProgress ?? now)) / 1000))
  const stage = downloadStages[t.stage ?? 'waiting']
  if (t.stage === 'cancelling') return <>等待云端确认</>
  if (seconds >= 15)
    return (
      <>
        {stage} · {seconds} 秒无进展
      </>
    )
  if (!t.rate) return <>{stage}</>
  return (
    <>
      {formatBytes(t.rate)}/s
      {t.bytes ? ' · ' + duration((t.bytes - t.received) / t.rate) : ''}
    </>
  )
}
export function Row({
  label,
  hint,
  children
}: {
  label: string
  hint?: string
  children: ReactNode
}) {
  return (
    <div className="prefRow row">
      <div>
        <h3>{label}</h3>
        {hint && <small>{hint}</small>}
      </div>
      {children}
    </div>
  )
}
export function Switch({
  value,
  onChange,
  label,
  disabled = false
}: {
  value: boolean
  onChange: (v: boolean) => void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-label={label}
      aria-checked={value}
      disabled={disabled}
      onClick={() => onChange(!value)}
    >
      <span />
    </button>
  )
}
export function Modal({
  title,
  hint,
  children,
  close,
  wide = false
}: {
  title: string
  hint: string
  children: ReactNode
  close?: () => void
  wide?: boolean
}) {
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) close?.()
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="overlay" />
        <Dialog.Content
          className={'modal ' + (wide ? 'wide' : '')}
          onInteractOutside={(e) => e.preventDefault()}
        >
          <div className="flex items-center justify-between">
            <Dialog.Title>{title}</Dialog.Title>
            {close && (
              <Dialog.Close asChild>
                <button className="icon" title="关闭">
                  <X />
                </button>
              </Dialog.Close>
            )}
          </div>
          <Dialog.Description className="desc">{hint}</Dialog.Description>
          {children}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
export function ErrorLine({ text }: { text?: string }) {
  return text ? (
    <div className="errorline">
      <AlertCircle size={16} />
      <span>{text}</span>
    </div>
  ) : null
}
export function TaskRow({
  t,
  run,
  small = false,
  children
}: {
  t: Task
  run: Run
  small?: boolean
  children?: ReactNode
}) {
  const running = t.status === 'running',
    waiting = t.status === 'queued',
    progress = t.bytes ? Math.min((t.received / t.bytes) * 100, 100) : 0
  const labels = {
    queued: '排队中',
    running:
      t.stage === 'cancelling'
        ? downloadStages.cancelling
        : t.stage === 'verifying'
          ? '校验中'
          : '下载中',
    done: t.result || '已完成',
    failed: '失败',
    cancelled: '已取消'
  }
  return (
    <div className={'task ' + t.status}>
      <div className="taskIcon">
        <FileBox size={19} />
      </div>
      <div className="grow min-w-0">
        <div className="truncate taskName" title={t.name}>
          {t.name}
        </div>
        <div className="taskMeta">
          <Folder size={12} />
          <span className="truncate" title={t.project + '/' + downloadPath(t)}>
            {t.destination === 'file' ? t.folder || '项目根目录' : 'models/' + t.folder}
          </span>
          <span>·</span>
          <span>{t.source}</span>
          {!!t.bytes && (
            <>
              <span>·</span>
              <span>{formatBytes(t.bytes)}</span>
            </>
          )}
        </div>
        {running && (
          <div className="progress">
            <span style={{ width: progress + '%' }} />
          </div>
        )}
        {t.error && !small && <div className="textError">{t.error}</div>}
      </div>
      {children}
      <div className="text-right">
        <span className={'taskStatus ' + t.status}>
          {running ? <LoaderCircle className="spin" /> : t.status === 'done' ? <Check /> : null}
          {running && t.stage === 'receiving' && t.received
            ? progress
              ? progress.toFixed(1) + '%'
              : '已接收 ' + formatBytes(t.received)
            : labels[t.status]}
        </span>
        {running && (
          <div className="taskMeta">
            <TransferStatus t={t} />
          </div>
        )}
      </div>
      {!small && (
        <div className="flex items-center">
          {(t.status === 'failed' || t.status === 'cancelled') && (
            <button
              className="icon"
              title="重新下载"
              onClick={() => run({ type: 'retry', id: t.id })}
            >
              <RotateCcw />
            </button>
          )}
          {running || waiting ? (
            <button
              className="icon"
              title="取消任务"
              disabled={t.stage === 'cancelling'}
              onClick={() => run({ type: 'cancel', id: t.id })}
            >
              <X />
            </button>
          ) : (
            <button
              className="icon"
              title="移除记录（保留云盘文件）"
              onClick={() => run({ type: 'remove', id: t.id })}
            >
              <Trash2 />
            </button>
          )}
        </div>
      )}
    </div>
  )
}
export const cleanError = (e: unknown) =>
  String(e instanceof Error ? e.message : e).replace(
    /^Error invoking remote method [^:]+:[^']*': (?:Error: )?/,
    ''
  )
