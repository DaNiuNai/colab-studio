import { useState } from 'react'
import {
  ArrowRight,
  ArrowUpRight,
  Check,
  ChevronRight,
  Clock3,
  CloudDownload,
  Coins,
  Copy,
  ExternalLink,
  Globe,
  HardDrive,
  LoaderCircle,
  Play,
  RefreshCw,
  RotateCw,
  Server,
  Square,
  Zap
} from 'lucide-react'
import { hardware, type GPU, type State } from '../../shared/types'
import { ChipArt, Device, DriveLogo } from './components/Artwork'
import { Clock, ErrorLine, Modal, Switch, TaskRow, formatBytes, type Props } from './components/ui'

const specs: Record<GPU, [string, string]> = {
  CPU: ['通用计算', '浏览与调试'],
  T4: ['16 GB', '轻量生成'],
  L4: ['24 GB', '日常生图'],
  A100: ['40 / 80 GB', '大型模型'],
  G4: ['96 GB', '视频生成']
}
const stages = [
  ['checking', '检查账号与余额'],
  ['creating', '申请云端实例'],
  ['mounting', '挂载 Google Drive'],
  ['installing', '安装 ComfyUI 依赖'],
  ['starting', '启动 ComfyUI 服务'],
  ['connecting', '建立 SSH 隧道']
]
const number = (n?: number) =>
  n === undefined
    ? '—'
    : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
function Meter({ title, total, free }: { title: string; total?: number; free?: number }) {
  const used = (total || 0) - (free || 0)
  return (
    <div>
      <div className="row">
        <span>{title}</span>
        <small>{total ? formatBytes(used) + ' / ' + formatBytes(total) : '读取中'}</small>
      </div>
      <div className="progress">
        <span
          style={{ width: total ? Math.max(0, Math.min((used / total) * 100, 100)) + '%' : '0%' }}
        />
      </div>
    </div>
  )
}
function Summary({ state: s }: { state: State }) {
  return (
    <div className="summary">
      <ChipArt />
      <div>
        <label>
          <Coins />
          剩余计算单元
        </label>
        <strong>
          {number(s.usage?.balance)}
          <em>CU</em>
        </strong>
      </div>
      <div title="账号下所有实例的总消耗">
        <label>
          <Zap />
          当前消耗
        </label>
        <strong>
          {number(s.usage?.rate)}
          <em>CU/h</em>
        </strong>
      </div>
      {s.canvas ? (
        <div>
          <label>
            <Clock3 />
            本次运行
          </label>
          <strong className="timer">
            <Clock since={s.canvas.since} />
          </strong>
        </div>
      ) : (
        <div>
          <label>
            <Server />
            活跃实例
          </label>
          <strong>
            {s.usage?.active ?? '—'}
            <em>个</em>
          </strong>
        </div>
      )}
    </div>
  )
}
export function Dashboard({
  state: s,
  run,
  gotoDownloads,
  add,
  gotoLogs
}: { gotoDownloads: () => void; add: () => void; gotoLogs: () => void } & Props) {
  const [gpu, pick] = useState(s.settings.gpu),
    [auto, toggle] = useState(s.settings.autoOpen)
  const [confirm, setConfirm] = useState<'start' | 'stop' | 'restart'>(),
    [copied, setCopied] = useState(false)
  const selected = s.canvas?.gpu || gpu
  const idle = s.phase === 'idle',
    ready = s.phase === 'ready',
    restarting = s.phase === 'restarting',
    recover = s.phase === 'recovery',
    stopping = s.phase === 'stopping'
  const active = stages.findIndex((x) => x[0] === s.phase)
  const url = 'http://127.0.0.1:' + s.port + '/'
  const recent = [...s.queue]
    .reverse()
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
    .slice(0, 3)
  return (
    <>
      <Summary state={s} />
      <ErrorLine text={s.error || s.accountError} />
      {s.nodeWarning && (
        <div className="note" role="status">
          <span>{s.nodeWarning}</span>
          <button className="link ml-auto" onClick={gotoLogs}>
            查看日志 <ChevronRight />
          </button>
        </div>
      )}
      {s.cpu && !s.queueState && (
        <div className="row panel alert">
          <span>有未确认释放的下载实例，请检查计费。</span>
          <button className="btn" onClick={() => run({ type: 'retryStop' })}>
            重试释放
          </button>
        </div>
      )}
      <div className="sectionHead">
        <h2>{idle ? '运行环境' : 'ComfyUI 实例'}</h2>
        <span className={'status ' + (ready ? 'live' : idle ? '' : 'pending')}>
          <i />
          {idle
            ? '未启动'
            : ready
              ? '运行中'
              : recover
                ? '连接中断'
                : stopping
                  ? '停止中'
                  : restarting
                    ? '重启中'
                    : '启动中'}
        </span>
      </div>
      {idle ? (
        <>
          <div className="hardware" role="radiogroup" aria-label="硬件选择">
            {hardware.map((item) => (
              <button
                key={item}
                role="radio"
                aria-checked={gpu === item}
                className={'hardwareCard ' + (gpu === item ? 'selected' : '')}
                onClick={() => pick(item)}
              >
                <span className="radio">{gpu === item && <Check size={11} strokeWidth={3} />}</span>
                <Device gpu={item} />
                <div className="hwName">{item}</div>
                <span className="hwSpec">{specs[item][0]}</span>
                <span className="hwDesc">{specs[item][1]}</span>
              </button>
            ))}
          </div>
          <div className="row launchRow">
            <div className="inlineInfo" title={'挂载 Google Drive · ' + s.settings.driveFolder}>
              <DriveLogo />
              <span className="truncate">{s.settings.driveFolder}</span>
            </div>
            <span className="vert" />
            <div className="inlineInfo">
              <Switch label="自动打开浏览器" value={auto} onChange={toggle} />
              自动打开浏览器
            </div>
            <button
              className="btn primary launch ml-auto"
              disabled={s.refreshing || !!s.queueState}
              title={s.queueState ? '请先等待下载任务结束' : ''}
              onClick={() => setConfirm('start')}
            >
              <Play size={15} fill="currentColor" />
              启动 ComfyUI
            </button>
          </div>
        </>
      ) : (
        <section className="panel livePanel">
          <div className="row">
            <div className="flex gap-3 items-center min-w-0">
              <Device gpu={selected} />
              <div className="min-w-0">
                <h3 className="truncate">
                  {selected} ·{' '}
                  {s.stats?.gpu?.split(' : ')[1]?.split(' : ')[0] || s.canvas?.name || '分配实例'}
                </h3>
                <small>
                  {s.canvas?.folder || s.settings.driveFolder} ·{' '}
                  {s.canvas?.mounted ? '云盘已挂载' : '等待云盘挂载'}
                </small>
              </div>
            </div>
            <button className="link" onClick={gotoLogs}>
              运行日志
              <ChevronRight />
            </button>
          </div>
          {ready && (
            <div className="meters">
              {selected !== 'CPU' && (
                <Meter title="显存" total={s.stats?.total} free={s.stats?.free} />
              )}
              <Meter title="内存" total={s.stats?.ram} free={s.stats?.ramFree} />
              <Meter title="临时磁盘（启动时）" total={s.stats?.disk} free={s.stats?.diskFree} />
            </div>
          )}
          {active >= 0 && (
            <div className="stages">
              {stages.map(([code, label], i) => (
                <div className={i <= active ? 'on' : ''} key={code}>
                  {i < active ? (
                    <Check />
                  ) : i === active ? (
                    <LoaderCircle className="spin" />
                  ) : (
                    <span className="dot" />
                  )}
                  {label}
                </div>
              ))}
            </div>
          )}
          {recover && (
            <p className="desc">原实例可能仍在计费。可尝试重连，或在调整节点设置后重启 ComfyUI。</p>
          )}
          {restarting && (
            <div className="inlineInfo" role="status">
              <LoaderCircle className="spin" />
              正在原实例重启 ComfyUI，云盘保持挂载…
            </div>
          )}
          {stopping ? (
            <div className="inlineInfo">
              <LoaderCircle className="spin" />
              等待云盘同步与实例释放…
            </div>
          ) : (
            <div className="flex flex-wrap gap-2 items-center">
              {ready && (
                <button
                  className="link"
                  title="复制本地地址"
                  onClick={async () => {
                    await navigator.clipboard.writeText(url)
                    setCopied(true)
                    setTimeout(() => setCopied(false), 1500)
                  }}
                >
                  <Globe />
                  {url}
                  {copied ? <Check /> : <Copy />}
                </button>
              )}
              {(ready || recover) && s.canvas?.mounted && (
                <button
                  className="btn ml-auto"
                  disabled={!!s.queueState}
                  title={s.queueState ? '请先等待下载任务结束' : '保留实例和云盘挂载'}
                  onClick={() => setConfirm('restart')}
                >
                  <RotateCw />
                  重启 ComfyUI
                </button>
              )}
              <button
                className={
                  'btn danger' + ((ready || recover) && s.canvas?.mounted ? '' : ' ml-auto')
                }
                onClick={() => setConfirm('stop')}
              >
                <Square />
                {active >= 0 ? '取消启动' : '停止实例'}
              </button>
              {ready && (
                <button className="btn primary" onClick={() => run({ type: 'open' })}>
                  打开 ComfyUI <ExternalLink />
                </button>
              )}
              {recover && (
                <button className="btn primary" onClick={() => run({ type: 'reconnect' })}>
                  <RefreshCw />
                  重新连接
                </button>
              )}
            </div>
          )}
        </section>
      )}
      <div className="sep" />
      <div className="sectionHead">
        <h2>最近下载</h2>
        <button className="link" onClick={gotoDownloads}>
          查看全部 <ArrowRight />
        </button>
      </div>
      {recent.length ? (
        <div className="panel">
          {recent.map((t) => (
            <TaskRow key={t.id} t={t} small run={run} />
          ))}
        </div>
      ) : (
        <div className="blank">
          <div className="blankIcon">
            <CloudDownload />
          </div>
          <div>
            <h3>暂无下载任务</h3>
            <p>从 Civitai、Hugging Face 或直链添加模型</p>
          </div>
          <button className="btn ml-auto" onClick={add}>
            添加模型
            <ArrowUpRight />
          </button>
        </div>
      )}
      {confirm && (
        <Modal
          title={
            confirm === 'start'
              ? `启动 ${gpu} 实例`
              : confirm === 'restart'
                ? '重启 ComfyUI？'
                : '停止当前实例？'
          }
          hint={
            confirm === 'start'
              ? '从实例分配开始计费，安装和空闲时间也会消耗计算单元。'
              : '未完成的生成会中断，请先在 ComfyUI 中保存工作流。'
          }
          close={() => setConfirm(undefined)}
        >
          <div className="note">
            <HardDrive />
            <div>
              {confirm === 'start'
                ? `Drive 授权覆盖整个云盘，项目文件保存在 ${s.settings.driveFolder}。新实例可能需要手动授权。`
                : confirm === 'restart'
                  ? '保留当前实例和云盘挂载，继续计费。重启将应用已保存的节点设置，就绪后请刷新画布。'
                  : '关闭画布后将同步 Google Drive 并释放这个实例。'}
              {confirm !== 'stop' && s.settings.customNodes && (
                <p>将加载云盘中的自定义节点。请确认扩展可信，它们可访问整个 Drive。</p>
              )}
            </div>
          </div>
          <div className="actions">
            <button className="btn" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button
              className={'btn ' + (confirm === 'stop' ? 'dangerFill' : 'primary')}
              onClick={() => {
                void run(
                  confirm === 'start' ? { type: 'start', gpu, autoOpen: auto } : { type: confirm }
                )
                setConfirm(undefined)
              }}
            >
              {confirm === 'start' ? '确认启动' : confirm === 'restart' ? '确认重启' : '确认停止'}
            </button>
          </div>
        </Modal>
      )}
    </>
  )
}
