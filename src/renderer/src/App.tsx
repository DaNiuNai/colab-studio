import { useEffect, useRef, useState } from 'react'
import {
  ArrowUpRight,
  Download,
  ExternalLink,
  LayoutDashboard,
  LoaderCircle,
  PanelLeft,
  Plus,
  RefreshCw,
  ScrollText,
  Settings2,
  X
} from 'lucide-react'
import type { Action, State } from '../../shared/types'
import logo from './assets/brand.svg'
import { Dashboard } from './Dashboard'
import { AddDownload, DirectoryOptions, Downloads } from './Downloads'
import { Logs, Preferences } from './Preferences'
import { GoogleLogo } from './components/Artwork'
import { Modal, cleanError } from './components/ui'
const pages = ['工作台', '下载管理', '运行日志', '设置']
const icons = [LayoutDashboard, Download, ScrollText, Settings2]

function App() {
  const [s, set] = useState<State>()
  const [page, go] = useState(0),
    [fold, collapse] = useState(false),
    [dialog, newTask] = useState(false)
  const [error, setError] = useState(''),
    [code, setCode] = useState('')
  const content = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const unsub = window.studio.watch(set)
    window.studio
      .state()
      .then(set)
      .catch((e) => setError(cleanError(e)))
    return unsub
  }, [])
  useEffect(() => {
    document.documentElement.dataset.theme = s?.settings.theme || 'system'
  }, [s?.settings.theme])
  useEffect(() => {
    content.current?.scrollTo(0, 0)
  }, [page])
  useEffect(() => {
    if (!error) return
    const id = setTimeout(() => setError(''), 6500)
    return () => clearTimeout(id)
  }, [error])
  async function run(action: Action) {
    try {
      await window.studio.invoke(action)
      return true
    } catch (e) {
      setError(cleanError(e))
      return false
    }
  }
  if (!s) return <div className="empty">{error || '正在载入工作台…'}</div>
  const add = (): void => newTask(true)
  const count = s.queue.filter((t) => ['running', 'queued'].includes(t.status)).length
  const mac = window.studio.platform === 'darwin'
  const status = s.accountError
    ? '连接异常'
    : s.usage
      ? '已连接'
      : s.refreshing
        ? '检查中'
        : '待连接'
  function nav(i: number) {
    const Icon = icons[i]
    return (
      <button
        key={i}
        className={'nav ' + (page === i ? 'active' : '')}
        onClick={() => go(i)}
        title={pages[i]}
      >
        <Icon />
        <span>{pages[i]}</span>
        {i === 1 && !!count && <b>{count}</b>}
      </button>
    )
  }
  return (
    <div className={`shell ${fold ? 'fold' : ''} ${mac ? 'mac' : ''}`}>
      <aside>
        <div className="brand">
          <img src={logo} width={28} height={28} />
          <span>Colab Studio</span>
        </div>
        <nav>{[0, 1, 2].map(nav)}</nav>
        <div className="grow" />
        {s.phase === 'ready' && !fold && (
          <button className="asideLive" onClick={() => run({ type: 'open' })}>
            <i />
            {s.canvas?.gpu} · 运行中 <ArrowUpRight />
          </button>
        )}
        {nav(3)}
        <div className="account">
          <span className="avatar">
            <GoogleLogo />
          </span>
          <div>
            <h3>Google Colab</h3>
            <small>
              <i className={status === '已连接' ? 'green' : ''} />
              {status}
            </small>
          </div>
        </div>
      </aside>
      <main>
        <header>
          <button
            className="icon"
            title={fold ? '展开侧栏' : '收起侧栏'}
            onClick={() => collapse(!fold)}
          >
            <PanelLeft />
          </button>
          <span className="vert" />
          <h1>{pages[page]}</h1>
          <div className="grow" />
          {s.usage && (
            <small className="sync">
              更新于 {new Date(s.usage.time).toLocaleTimeString('zh-CN', { hour12: false })}
            </small>
          )}
          <button
            className="icon"
            title="刷新用量"
            disabled={s.refreshing || s.closing}
            onClick={() => run({ type: 'refresh' })}
          >
            <RefreshCw className={s.refreshing ? 'spin' : ''} />
          </button>
          {page !== 1 && (
            <button className="btn compact" onClick={add}>
              <Plus />
              新建下载
            </button>
          )}
        </header>
        <div className="scroll" ref={content}>
          <div className="content">
            {page === 0 ? (
              <Dashboard
                state={s}
                run={run}
                gotoDownloads={() => go(1)}
                gotoLogs={() => go(2)}
                add={add}
              />
            ) : page === 1 ? (
              <Downloads state={s} run={run} add={add} />
            ) : page === 2 ? (
              <Logs state={s} run={run} />
            ) : (
              <Preferences state={s} run={run} />
            )}
          </div>
        </div>
      </main>
      <DirectoryOptions />
      {dialog && (
        <AddDownload
          state={s}
          close={() => newTask(false)}
          finish={() => {
            newTask(false)
            go(1)
          }}
        />
      )}
      {s.auth && !s.closing && (
        <Modal
          title={s.auth.kind === 'drive' ? '挂载 Google Drive' : '登录 Google Colab'}
          hint={
            s.auth.kind === 'drive'
              ? '请在浏览器中选择与 Colab 相同的账号，完成云盘授权后回到这里。挂载权限覆盖整个 Drive。'
              : '在浏览器中完成登录，将 Google 返回的一次性授权码粘贴到下方。'
          }
        >
          {s.auth.canOpen && (
            <button className="link" onClick={() => run({ type: 'authOpen' })}>
              <ExternalLink />
              打开 Google 授权页面
            </button>
          )}
          {s.auth.kind === 'login' && (
            <input
              className="mt-3"
              type="password"
              autoComplete="off"
              placeholder="一次性授权码"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          )}
          <div className="actions">
            <button
              className="btn"
              onClick={() => {
                setCode('')
                void run({ type: 'authCancel' })
              }}
            >
              取消
            </button>
            <button
              className="btn primary"
              disabled={s.auth.kind === 'login' && !code.trim()}
              onClick={() => {
                void run({ type: 'authReply', value: code })
                setCode('')
              }}
            >
              {s.auth.kind === 'login' ? '确认登录' : '已完成授权'}
            </button>
          </div>
        </Modal>
      )}
      {s.closing && (
        <Modal title="正在安全退出" hint="正在结束任务并释放云端实例，请保持网络连接。">
          <LoaderCircle className="spin" />
        </Modal>
      )}
      {error && (
        <div className="toast" role="alert">
          {error}
          <button className="icon" onClick={() => setError('')}>
            <X />
          </button>
        </div>
      )}
    </div>
  )
}
export default App
