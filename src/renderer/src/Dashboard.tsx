import { useState } from 'react'
import {
  ArrowRight,
  Check,
  ChevronDown,
  Clock3,
  CloudDownload,
  Coins,
  Copy,
  Download,
  ExternalLink,
  Globe,
  LoaderCircle,
  Plus,
  RefreshCw,
  RotateCw,
  ScrollText,
  Search,
  Server,
  Square,
  X,
  Zap
} from 'lucide-react'
import { apps, type AppId } from '../../shared/apps'
import {
  hardwareLabel,
  isDownloading,
  type InstanceState,
  type Phase,
  type State
} from '../../shared/types'
import { appViews, instanceTitle, memoryLabel } from './apps'
import { ChipArt, Device } from './components/Artwork'
import { Clock, ErrorLine, Modal, TaskRow, formatBytes, type Props } from './components/ui'
import { NewInstance } from './NewInstance'
import { ExternalInstance } from './ExternalInstance'

const phases: Record<Phase, string> = {
  idle: '启动失败',
  waiting: '等待分配',
  checking: '检查余额',
  creating: '分配实例',
  mounting: '挂载云盘',
  installing: '准备环境',
  starting: '启动服务',
  connecting: '建立连接',
  ready: '运行中',
  recovery: '连接中断',
  restarting: '重启中',
  stopping: '停止中'
}
const filters = ['全部状态', '运行中', '启动中', '需要处理', '停止中', '本机创建', '外部实例']
function group(phase: Phase) {
  if (phase === 'ready') return 1
  if (phase === 'idle' || phase === 'recovery') return 3
  return phase === 'stopping' ? 4 : 2
}
const number = (n?: number) =>
  n === undefined
    ? '—'
    : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })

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
          账号总消耗
        </label>
        <strong>
          {number(s.usage?.rate)}
          <em>CU/h</em>
        </strong>
      </div>
      <div title="账号下的全部活跃实例，包括其他设备创建的实例">
        <label>
          <Server />
          账号活跃实例
        </label>
        <strong>
          {s.usage?.active ?? '—'}
          <em>个</em>
        </strong>
      </div>
    </div>
  )
}

function Meter({ title, total, free }: { title: string; total?: number; free?: number }) {
  const used = total && free !== undefined ? Math.max(0, total - free) : undefined
  const percent =
    total && used !== undefined ? Math.min(100, Math.round((used / total) * 100)) : undefined
  return (
    <div
      className="usageMeter"
      title={used === undefined ? '暂无数据' : formatBytes(used) + ' / ' + formatBytes(total)}
    >
      {title}
      <div className="progress">
        <span style={{ width: (percent ?? 0) + '%' }} />
      </div>
      <strong>{percent === undefined ? '—' : percent + '%'}</strong>
    </div>
  )
}

type ViewProps = Props & {
  gotoLogs: (instance: string) => void
  add: (instance?: string) => void
}

function InstanceCard({
  current,
  state,
  run,
  gotoLogs,
  add
}: ViewProps & { current: InstanceState }) {
  const [details, expand] = useState(false)
  const [copied, setCopied] = useState(false)
  const [confirm, setConfirm] = useState<
    'restart' | 'stop' | 'forceStop' | 'forget' | 'continueStart'
  >()
  const { id, phase, session, stats, gpu, port, label } = current
  const appId = current.appId as AppId
  const { name, interruptHint } = apps[appId]
  const view = appViews[appId]
  const ready = phase === 'ready'
  const recover = phase === 'recovery'
  const missing = recover && current.listed === false
  const retryStop = recover && session?.stage === 'stopping'
  const unfinished =
    recover && !retryStop && session && (!session.mounted || session.stage === 'installing')
  const verifying = recover && state.refreshing && current.listed === undefined
  const continueText = session?.mounted ? '继续安装' : '继续挂载'
  const failed = phase === 'idle'
  const stopping = phase === 'stopping'
  const downloading = isDownloading(state, session)
  const canForce = (ready || recover) && !!session && !missing && !verifying
  const force = confirm === 'forceStop'
  const blocked = '请先等待此实例的下载结束或取消下载'
  const url = 'http://127.0.0.1:' + port + '/'
  const title = instanceTitle(current)
  const warning = view.warning(state.settings)
  const canRestart = canForce && session?.mounted && !unfinished && !retryStop
  const stopText = retryStop
    ? '重试停止'
    : group(phase) === 2 && phase !== 'restarting'
      ? '取消启动'
      : '停止实例'
  function recoveryMessage() {
    if (missing) return '账号列表中没有匹配的实例。请刷新核对，确认后可移除本地记录。'
    if (verifying) return '正在核对账号实例。'
    if (retryStop) return '上次停止未确认，可能仍在计费。请手动重试停止。'
    if (unfinished)
      return session?.mounted
        ? '可先尝试重新连接，或在原实例上继续安装。'
        : '请在原实例上继续挂载云盘并完成启动，或停止实例。'
    return '原实例可能仍在计费。' + view.recoveryHint
  }
  const formatUsage = (total?: number, free?: number) =>
    total && free !== undefined ? formatBytes(total - free) + ' / ' + formatBytes(total) : '—'
  return (
    <section className="panel instanceCard" aria-label={title} data-instance={id}>
      <div className="row instanceMain">
        <button
          className="instanceIdentity"
          onClick={() => expand(!details)}
          aria-expanded={details}
          title={title}
        >
          <span className="deviceTile">
            <Device gpu={gpu} />
          </span>
          <span className="min-w-0">
            <span className="instanceName">
              <strong className="truncate">{label || name}</strong>
              <span
                className={
                  'status ' + (ready ? 'live' : failed || recover ? 'attention' : 'pending')
                }
              >
                {group(phase) === 2 || stopping ? <LoaderCircle className="spin" /> : <i />}
                {missing ? '未找到实例' : unfinished || retryStop ? '操作中断' : phases[phase]}
              </span>
              {downloading && (
                <span className="downloadFlag" title="正在下载">
                  <Download />
                  下载中
                </span>
              )}
            </span>
            <small className="instanceMeta">
              {label && name + ' · '}
              {hardwareLabel(current)} · <span>#{id.slice(-6)}</span>
            </small>
          </span>
        </button>
        <div className="instanceActions">
          {ready && (
            <button
              className="btn openInstance"
              onClick={() => run({ type: 'open', instance: id })}
            >
              <ExternalLink />
              打开
            </button>
          )}
          {unfinished && !missing && (
            <button
              className="btn openInstance"
              disabled={verifying}
              onClick={() => setConfirm('continueStart')}
            >
              {continueText}
            </button>
          )}
          {recover && session?.mounted && !missing && !retryStop && (
            <button
              className="btn openInstance"
              disabled={verifying}
              onClick={() => run({ type: 'reconnect', instance: id })}
            >
              <RefreshCw />
              重新连接
            </button>
          )}
          {canRestart && (
            <button
              className="icon"
              aria-label={'重启 ' + name}
              title={downloading ? blocked : '重启 ' + title}
              disabled={downloading}
              onClick={() => setConfirm('restart')}
            >
              <RotateCw />
            </button>
          )}
          {failed || missing ? (
            <button
              className="btn"
              disabled={missing && (state.refreshing || !!state.sessionsError)}
              onClick={() => (missing ? setConfirm('forget') : run({ type: 'stop', instance: id }))}
            >
              移除记录
            </button>
          ) : (
            !stopping && (
              <button
                className={retryStop ? 'btn stopInstance' : 'icon stopInstance'}
                title={(downloading && canForce ? '强制停止实例' : stopText) + ' · ' + title}
                aria-label={stopText}
                disabled={verifying || (downloading && !canForce)}
                onClick={() => setConfirm(downloading ? 'forceStop' : 'stop')}
              >
                <Square />
                {retryStop && '重试停止'}
              </button>
            )
          )}
          <span className="vert" />
          <button
            className="icon detailsToggle"
            aria-label={details ? '收起详情' : '实例详情'}
            aria-expanded={details}
            onClick={() => expand(!details)}
          >
            <ChevronDown />
          </button>
        </div>
      </div>
      {ready && (
        <div className="instanceMetrics">
          <span title="本次运行时长">
            <Clock3 />
            {session && <Clock since={session.since} />}
          </span>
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
            127.0.0.1:{port}
            {copied ? <Check /> : <Copy />}
          </button>
          {current.hasStats && gpu !== 'CPU' && (
            <Meter title="显存" total={stats?.total} free={stats?.free} />
          )}
          {current.hasStats && <Meter title="内存" total={stats?.ram} free={stats?.ramFree} />}
        </div>
      )}
      {recover && (
        <p className="desc">
          {session?.stage && <>上次记录为「{phases[session.stage]}」。</>}
          {recoveryMessage()}
        </p>
      )}
      {phase === 'waiting' && <p className="desc">正在等待上一台实例完成分配和云盘挂载。</p>}
      {downloading && canForce && (
        <p className="desc">
          请先尝试取消下载。若任务无响应，可{' '}
          <button className="link" onClick={() => setConfirm('forceStop')}>
            强制停止实例
          </button>
          。
        </p>
      )}
      <ErrorLine text={current.error} />
      {current.warning && <div className="note">{current.warning}</div>}
      {details && (
        <dl className="instanceDetails">
          <div>
            <dt>实例编号</dt>
            <dd>{id}</dd>
          </div>
          <div>
            <dt>应用版本</dt>
            <dd>
              {name} {session?.version}
            </dd>
          </div>
          {session?.endpoint && (
            <div className="col-span-2">
              <dt>实例端点</dt>
              <dd>{session.endpoint}</dd>
            </div>
          )}
          <div>
            <dt>云盘项目</dt>
            <dd>
              {session?.folder || state.settings.driveFolder} ·{' '}
              {session?.mounted ? '已挂载' : '未挂载'}
            </dd>
          </div>
          {session?.output && (
            <div>
              <dt>输出目录</dt>
              <dd>{session.output}</dd>
            </div>
          )}
          {session && (
            <div>
              <dt>创建时间</dt>
              <dd>{new Date(session.since).toLocaleString('zh-CN', { hour12: false })}</dd>
            </div>
          )}
          {stats && (
            <>
              <div>
                <dt>设备</dt>
                <dd>{stats.gpu}</dd>
              </div>
              {gpu !== 'CPU' && (
                <div>
                  <dt>显存</dt>
                  <dd>{formatUsage(stats.total, stats.free)}</dd>
                </div>
              )}
              <div>
                <dt>内存</dt>
                <dd>{formatUsage(stats.ram, stats.ramFree)}</dd>
              </div>
              <div>
                <dt>启动时磁盘</dt>
                <dd>{formatUsage(stats.disk, stats.diskFree)}</dd>
              </div>
            </>
          )}
        </dl>
      )}
      {(details || recover || current.warning || current.error) && (
        <div className="instanceTools">
          <button className="link" onClick={() => gotoLogs(id)}>
            <ScrollText />
            查看日志
          </button>
          {ready && session?.mounted && (
            <button className="link" onClick={() => add(id)}>
              <Download />
              在此实例下载
            </button>
          )}
          {canForce && !downloading && (
            <button className="link" onClick={() => setConfirm('forceStop')}>
              强制停止实例
            </button>
          )}
        </div>
      )}
      {(confirm === 'forget' || confirm === 'continueStart') && (
        <Modal
          title={confirm === 'forget' ? '移除本地记录？' : continueText + '？'}
          hint={title}
          close={() => setConfirm(undefined)}
        >
          <div className="note">
            {confirm === 'forget'
              ? '只移除本地记录，不会停止云端实例。请确认原实例已释放，或已在其他入口管理。'
              : '使用原实例继续启动，不申请新硬件。若服务已启动，继续安装可能会中断正在运行的任务。'}
          </div>
          <div className="actions">
            <button className="btn" onClick={() => setConfirm(undefined)}>
              取消
            </button>
            <button
              className={'btn ' + (confirm === 'forget' ? 'dangerFill' : 'primary')}
              disabled={
                confirm === 'forget'
                  ? !missing || state.refreshing || !!state.sessionsError
                  : !unfinished || missing
              }
              onClick={() => {
                void run({ type: confirm, instance: id })
                setConfirm(undefined)
              }}
            >
              {confirm === 'forget' ? '确认移除' : '确认继续'}
            </button>
          </div>
        </Modal>
      )}
      {confirm &&
        confirm !== 'forget' &&
        confirm !== 'continueStart' &&
        !stopping &&
        !failed &&
        !missing && (
          <Modal
            title={
              force
                ? '强制停止实例？'
                : confirm === 'restart'
                  ? '重启 ' + name + '？'
                  : stopText + '？'
            }
            hint={interruptHint}
            close={() => setConfirm(undefined)}
          >
            <div className="confirmTarget">
              <Device gpu={gpu} />
              <div>
                <h3>{title}</h3>
                <small>{id}</small>
              </div>
            </div>
            <div className="note">
              <div>
                {force
                  ? '将中断此实例的所有任务，跳过 Google Drive 同步并直接释放实例。未同步的文件可能丢失。其他实例不受影响。'
                  : confirm === 'restart'
                    ? '保留当前实例和云盘挂载，继续计费。' + view.restartHint
                    : '只释放所选实例，其他实例继续运行。已挂载的云盘将在释放前同步。'}
                {confirm === 'restart' && warning && <p>{warning}</p>}
                {downloading && !force && <p>{blocked}</p>}
              </div>
            </div>
            <div className="actions">
              <button className="btn" onClick={() => setConfirm(undefined)}>
                取消
              </button>
              <button
                className={'btn ' + (confirm === 'restart' ? 'primary' : 'dangerFill')}
                disabled={force ? !canForce : downloading || (confirm === 'restart' && !canRestart)}
                onClick={() => {
                  void run({ type: confirm, instance: id })
                  setConfirm(undefined)
                }}
              >
                {force ? '确认强制停止' : confirm === 'restart' ? '确认重启' : '确认停止'}
              </button>
            </div>
          </Modal>
        )}
    </section>
  )
}

export function Dashboard({ gotoDownloads, ...props }: ViewProps & { gotoDownloads: () => void }) {
  const { state: s, run, add } = props
  const [creating, create] = useState(false)
  const [filter, setFilter] = useState(0)
  const [search, setSearch] = useState('')
  const all = Object.values(s.instances)
  const total = all.length + s.externalInstances.length
  const active =
    all.filter((item) => item.phase !== 'idle' && item.listed !== false).length +
    s.externalInstances.length
  const query = search.trim().toLowerCase()
  const filtered = all.filter(
    (item) =>
      (!filter || filter === 5 || group(item.phase) === filter) &&
      [
        instanceTitle(item),
        apps[item.appId as AppId].name,
        item.id,
        item.session?.endpoint,
        item.port,
        '本机创建'
      ]
        .join(' ')
        .toLowerCase()
        .includes(query)
  )
  const external = s.externalInstances.filter((item) => {
    const status = s.stoppingExternal === item.endpoint ? 4 : s.sessionsError ? 3 : 1
    return (
      (!filter || filter === 6 || filter === status) &&
      [
        item.name || '未命名实例',
        item.endpoint,
        item.variant,
        item.hardware,
        memoryLabel(item.shape),
        '外部实例'
      ]
        .join(' ')
        .toLowerCase()
        .includes(query)
    )
  })
  const recent = [...s.queue]
    .reverse()
    .sort((a, b) => Number(b.status === 'running') - Number(a.status === 'running'))
    .slice(0, 3)
  function reset() {
    setSearch('')
    setFilter(0)
  }
  return (
    <>
      <Summary state={s} />
      <ErrorLine text={s.error || s.accountError} />
      <ErrorLine
        text={
          s.sessionsError &&
          s.sessionsError +
            (s.sessionsTime ? ' 仍显示上次的列表，请点击刷新。' : ' 请点击刷新重试。')
        }
      />
      {s.queue.some((task) => task.interrupted) && (
        <div className="row panel alert">
          <span>上次下载中断，队列已暂停。请核对云盘文件后再继续。</span>
          <button className="btn" onClick={gotoDownloads}>
            查看下载
          </button>
        </div>
      )}
      {s.cpu && (
        <div className="row panel alert">
          <span>有未确认释放的下载实例，请检查计费。</span>
          <button className="btn" onClick={() => run({ type: 'retryStop' })}>
            重试释放
          </button>
        </div>
      )}
      <div className="sectionHead overviewHead">
        <h2>实例总览</h2>
        <span className="countBadge">{active}</span>
        <div className="grow" />
        {(total > 1 || s.externalInstances.length > 0 || filter > 0 || search) && (
          <div className="instanceFilters">
            <div className="search">
              <Search />
              <input
                aria-label="搜索实例"
                placeholder="名称、硬件或地址"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
              {search && (
                <button className="icon" aria-label="清除搜索" onClick={() => setSearch('')}>
                  <X />
                </button>
              )}
            </div>
            <select
              aria-label="筛选状态"
              value={filter}
              onChange={(e) => setFilter(+e.target.value)}
            >
              {filters.map((text, i) => (
                <option key={text} value={i}>
                  {text}
                </option>
              ))}
            </select>
          </div>
        )}
        <button className="btn primary" onClick={() => create(true)}>
          <Plus />
          新建实例
        </button>
      </div>
      <div className="instanceList">
        {filtered.map((item) => (
          <InstanceCard {...props} key={item.id} current={item} />
        ))}
        {external.map((item) => (
          <ExternalInstance key={item.endpoint} item={item} state={s} run={run} />
        ))}
        {!filtered.length && !external.length && (
          <div className="instanceEmpty panel">
            <span className="blankIcon">
              <Server />
            </span>
            <h3>
              {total
                ? '没有匹配的实例'
                : s.sessionsError
                  ? '未能获取账号实例'
                  : s.refreshing
                    ? '正在核对账号实例'
                    : '暂无实例'}
            </h3>
            {total ? (
              <button className="link" onClick={reset}>
                清除筛选
              </button>
            ) : (
              <p>点击「新建实例」启动应用，或点击右上角「刷新」查看账号实例。</p>
            )}
          </div>
        )}
      </div>
      {creating && (
        <NewInstance state={s} run={run} close={() => create(false)} onCreated={reset} />
      )}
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
            <p>从 Civitai、Hugging Face 或直链添加文件</p>
          </div>
          <button className="btn ml-auto" onClick={() => add()}>
            新建任务 <ArrowRight />
          </button>
        </div>
      )}
    </>
  )
}
