import { useState } from 'react'
import {
  ArrowRight,
  CloudDownload,
  Folder,
  LoaderCircle,
  Pause,
  Play,
  Plus,
  ShieldCheck,
  Trash2
} from 'lucide-react'
import { instanceTitle } from './apps'
import {
  folders,
  downloadPath,
  downloadTargets,
  type State,
  type Catalog,
  type Task
} from '../../shared/types'
import { cleanError, ErrorLine, Modal, TaskRow, formatBytes, type Props } from './components/ui'

function InstancePicker({
  state,
  instance,
  change
}: {
  state: State
  instance?: string
  change: (name: string) => void
}) {
  const targets = downloadTargets(state)
  const valid = targets.some(({ session }) => session.name === instance)
  return (
    <select
      aria-label="下载实例"
      disabled={!targets.length}
      value={valid ? instance : ''}
      onChange={(e) => change(e.target.value)}
    >
      <option value="" disabled>
        {!targets.length ? '暂无就绪实例' : instance ? '请重新选择实例' : '请选择实例'}
      </option>
      {targets.map(({ session }) => (
        <option key={session.name} value={session.name}>
          {instanceTitle(state.instances[session.name])}
        </option>
      ))}
    </select>
  )
}

function NoInstance({ gotoDashboard }: { gotoDashboard: () => void }) {
  return (
    <div className="note">
      暂无可用实例，请先在工作台启动或重连应用。
      <button className="link ml-auto" onClick={gotoDashboard}>
        去工作台 <ArrowRight />
      </button>
    </div>
  )
}

export function AddDownload({
  state: s,
  initialInstance,
  finish,
  close,
  gotoDashboard
}: Omit<Props, 'run'> & {
  initialInstance?: string
  finish: () => void
  close: () => void
  gotoDashboard: () => void
}) {
  const [destination, setDestination] = useState<'model' | 'file'>('model')
  const [instance, setInstance] = useState(initialInstance || '')
  const targets = downloadTargets(s)
  const valid = targets.some(({ session }) => session.name === instance)
  const model = destination === 'model'
  const [url, setUrl] = useState(''),
    [loading, setLoad] = useState(false),
    [data, setData] = useState<Catalog>(),
    [error, setError] = useState('')
  const [version, setVersion] = useState(0),
    [index, setIndex] = useState(0)
  const [name, setName] = useState(''),
    [folder, setFolder] = useState(''),
    [sha, setSha] = useState('')
  const v = data?.versions[version],
    file = v?.files[index]
  const ext = file?.name.match(/\.[A-Za-z0-9]+$/)?.[0] || ''
  const finalName =
    model && name.trim() && ext && !name.trim().toLowerCase().endsWith(ext.toLowerCase())
      ? name.trim() + ext
      : name.trim()
  const dir = folder.trim().replace(/\/+$/, '')
  function choose(info: Catalog, ver: number, idx: number) {
    setVersion(ver)
    setIndex(idx)
    const item = info.versions[ver].files[idx]
    setName(item.name)
    setFolder(model ? item.folder || s.settings.defaultFolder : '')
    setSha(item.sha || '')
  }
  async function parse() {
    if (!url.trim() || loading) return
    setLoad(true)
    setError('')
    try {
      const info = await window.studio.parse(url.trim())
      setData(info)
      choose(info, 0, 0)
    } catch (e) {
      setError(cleanError(e))
    } finally {
      setLoad(false)
    }
  }
  async function submit() {
    if (!data || !file || !v || !valid) return
    setLoad(true)
    setError('')
    try {
      if (!/^[a-f0-9]{64}$/i.test(sha.trim()) && sha.trim())
        throw Error('请填写完整的 SHA-256，或留空。')
      if (model && !finalName.includes('.')) throw Error('请填写含扩展名的文件名。')
      await window.studio.invoke({
        type: 'enqueue',
        instance,
        selection: {
          destination,
          url: url.trim(),
          version: v.id,
          file: file.fileId,
          name: finalName,
          folder: dir,
          sha: sha.trim() || undefined
        }
      })
      finish()
    } catch (e) {
      setError(cleanError(e))
    } finally {
      setLoad(false)
    }
  }
  return (
    <Modal
      title="新建下载"
      hint="支持 Civitai、Hugging Face 文件页和 HTTPS 下载直链。"
      close={loading && data ? undefined : close}
      wide
    >
      {!targets.length && <NoInstance gotoDashboard={gotoDashboard} />}
      <div className="grid grid-cols-[1fr_1.4fr] gap-3">
        <label className="field">
          下载类型
          <select
            value={destination}
            disabled={loading}
            onChange={(e) => {
              const next = e.target.value as 'model' | 'file'
              setDestination(next)
              setFolder(next === 'model' ? file?.folder || s.settings.defaultFolder : '')
            }}
          >
            <option value="model">模型</option>
            <option value="file">普通文件</option>
          </select>
        </label>
        <label className="field">
          下载实例
          <InstancePicker state={s} instance={instance} change={setInstance} />
        </label>
      </div>
      <label className="field">
        {model ? '模型链接' : '文件链接'}
        <div className="flex gap-2">
          <input
            autoFocus
            type="url"
            disabled={loading}
            value={url}
            onKeyDown={(e) => {
              if (e.key === 'Enter') void parse()
            }}
            placeholder="粘贴模型页面或文件链接"
            onChange={(e) => {
              setUrl(e.target.value)
              setData(undefined)
              setError('')
            }}
          />
          <button className="btn primary" disabled={!url.trim() || loading} onClick={parse}>
            {loading && !data ? <LoaderCircle className="spin" /> : '解析'}
            <ArrowRight />
          </button>
        </div>
      </label>
      {data && v && file && (
        <>
          <div className="modelHeader">
            <div className="min-w-0">
              <h3 className="truncate" title={data.title}>
                {data.title}
              </h3>
              <small>{[data.source, v.base, file.precision].filter(Boolean).join(' · ')}</small>
            </div>
            {file.bytes && <strong>{formatBytes(file.bytes)}</strong>}
          </div>
          {(v.id !== undefined || data.versions.length > 1 || v.files.length > 1) && (
            <div className="grid grid-cols-[1fr_1.4fr] gap-3">
              <label className="field min-w-0">
                {model ? '模型版本' : '版本'}
                <select value={version} onChange={(e) => choose(data, +e.target.value, 0)}>
                  {data.versions.map((it, i) => (
                    <option key={i} value={i}>
                      {it.name} {it.base}
                    </option>
                  ))}
                </select>
              </label>
              <label className="field min-w-0">
                {model ? '权重文件' : '文件'}
                <select value={index} onChange={(e) => choose(data, version, +e.target.value)}>
                  {v.files.map((f, i) => (
                    <option key={i} value={i}>
                      {f.name || '原始文件'} {f.bytes ? formatBytes(f.bytes) : ''}
                    </option>
                  ))}
                </select>
              </label>
            </div>
          )}
          <div className="grid grid-cols-[1fr_1.4fr] gap-3">
            <label className="field">
              {model ? '目录（可直接输入）' : '项目内目录'}
              <input
                list={model ? 'folders' : undefined}
                value={folder}
                onChange={(e) => setFolder(e.target.value)}
                placeholder={model ? 'loras/Anima' : '留空保存到项目根目录'}
              />
            </label>
            <label className="field">
              文件名
              <input
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder={model ? '模型文件名及扩展名' : '文件名'}
              />
            </label>
          </div>
          <label className="field">
            SHA-256 校验值
            <input
              className="mono"
              readOnly={!!file.sha}
              value={sha}
              placeholder="可选，未提供时仅检查下载完整性"
              onChange={(e) => setSha(e.target.value)}
            />
          </label>
          <div className="note">
            <Folder />
            <span>
              {s.settings.driveFolder}/{downloadPath({ destination, folder: dir, name: finalName })}
            </span>
          </div>
          <p className="desc">使用所选实例的当前费率，下载完成后实例会继续运行。</p>
        </>
      )}
      <ErrorLine text={error} />
      <div className="actions">
        <button className="btn" onClick={close} disabled={loading && !!data}>
          取消
        </button>
        {data && (
          <button
            className="btn primary"
            disabled={loading || !valid || (model && !dir) || !finalName}
            onClick={submit}
          >
            {loading ? <LoaderCircle className="spin" /> : <Plus />}加入下载队列
          </button>
        )}
      </div>
    </Modal>
  )
}

const filters = ['全部', '进行中', '已完成', '失败', '已取消']
const group = (t: Task): number =>
  t.status === 'done' ? 2 : t.status === 'failed' ? 3 : t.status === 'cancelled' ? 4 : 1
export function Downloads({
  state: s,
  run,
  add,
  gotoDashboard
}: Props & { add: () => void; gotoDashboard: () => void }) {
  const [filter, setFilter] = useState(0)
  const list = s.queue.filter((t) => !filter || group(t) === filter)
  const sorted = [
    ...list.filter((t) => group(t) === 1),
    ...list.filter((t) => group(t) !== 1).reverse()
  ]
  const count = s.queue.filter((t) => group(t) === 1).length
  return (
    <>
      <div className="row pageHeading">
        <div>
          <h2>下载队列</h2>
          <p>
            {s.queuePaused
              ? '队列已暂停，当前文件下载结束后暂停后续任务。'
              : s.queueState || '任务按添加顺序执行，完成后保存在 Google Drive。'}
          </p>
        </div>
        <div className="flex gap-2">
          {(count > 0 || s.queuePaused) && (
            <button
              className="btn"
              onClick={() => run({ type: s.queuePaused ? 'resume' : 'pause' })}
            >
              {s.queuePaused ? <Play /> : <Pause />}
              {s.queuePaused ? '继续队列' : '暂停队列'}
            </button>
          )}
          <button className="btn primary" onClick={add}>
            <Plus />
            新建下载
          </button>
        </div>
      </div>
      <ErrorLine text={s.error} />
      {!downloadTargets(s).length && <NoInstance gotoDashboard={gotoDashboard} />}
      {s.cpu && (
        <div className="note">
          <button className="link" onClick={() => run({ type: 'retryStop' })}>
            重试释放未停止的 CPU 实例
          </button>
        </div>
      )}
      <div className="row tabs">
        {filters.map((label, i) => (
          <button
            key={label}
            className={filter === i ? 'tab active' : 'tab'}
            onClick={() => setFilter(i)}
          >
            {label}
            <span>{s.queue.filter((t) => !i || group(t) === i).length}</span>
          </button>
        ))}
        <button
          className="icon ml-auto"
          disabled={!s.queue.some((t) => t.status === 'done')}
          title="清除已完成记录"
          onClick={() => run({ type: 'clearCompleted' })}
        >
          <Trash2 />
        </button>
      </div>
      {sorted.length ? (
        <div className="panel">
          {sorted.map((t) => (
            <TaskRow t={t} key={t.id} run={run}>
              {t.status !== 'running' && t.status !== 'done' && (
                <InstancePicker
                  state={s}
                  instance={t.instance}
                  change={(instance) => run({ type: 'assign', id: t.id, instance })}
                />
              )}
            </TaskRow>
          ))}
        </div>
      ) : (
        <div className="empty">
          <div className="blankIcon">
            <CloudDownload />
          </div>
          <h3>{filter ? '此分类暂无任务' : '还没有下载任务'}</h3>
          {!filter && (
            <>
              <p>选择已就绪的实例，下载模型或普通文件到 Google Drive。</p>
              <button className="btn" onClick={add}>
                <Plus />
                添加第一个任务
              </button>
            </>
          )}
        </div>
      )}
      <p className="hint">
        <ShieldCheck />
        同名文件会保留原件。移除任务记录不会删除云盘文件。
      </p>
    </>
  )
}
export function DirectoryOptions() {
  return (
    <datalist id="folders">
      {folders.map((f) => (
        <option value={f} key={f} />
      ))}
    </datalist>
  )
}
