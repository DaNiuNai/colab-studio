import { useState } from 'react'
import { Check, Copy, FolderOpen, KeyRound, RotateCcw, Search, Trash2 } from 'lucide-react'
import { defaults, hardware, type Settings } from '../../shared/types'
import { appIds, apps } from '../../shared/apps'
import { appViews, instanceTitle } from './apps'
import { Row, Switch, type Props } from './components/ui'

export function Preferences({ state: s, run }: Props) {
  const [form, setForm] = useState(s.settings)
  const invalidVersion = appIds.some((id) => {
    const version = appViews[id].version
    return version && !version.valid(version.get(form))
  })
  const [key, setKey] = useState<string | undefined>()
  const [saved, setSaved] = useState(false)
  const [saving, setSaving] = useState(false)
  const [resetCount, setResetCount] = useState(0)
  const field = (name: 'proxy' | 'cli' | 'driveFolder', placeholder = '') => (
    <input
      value={String(form[name])}
      placeholder={placeholder}
      onChange={(e) => change(name, e.target.value)}
    />
  )
  function change<K extends keyof Settings>(name: K, value: Settings[K]) {
    setSaved(false)
    setForm({ ...form, [name]: value })
  }
  function restoreDefaults() {
    setForm(defaults)
    setKey(undefined)
    setSaved(false)
    // Reset app-local editor state, including manual ComfyUI version entry.
    setResetCount((count) => count + 1)
  }
  async function save() {
    setSaving(true)
    if (await run({ type: 'settings', settings: form, key })) {
      setSaved(true)
      setKey(undefined)
    }
    setSaving(false)
  }
  return (
    <div className="prefs">
      <div className="row save">
        <h2>偏好设置</h2>
        <div className="flex items-center gap-2">
          {form === defaults && !saved && <small role="status">已载入默认值，尚未保存</small>}
          <button
            className="btn"
            disabled={saving}
            title="仅重置表单，保留已保存的 Civitai 密钥"
            onClick={restoreDefaults}
          >
            <RotateCcw />
            恢复默认设置
          </button>
          <button className="btn primary" disabled={saving || invalidVersion} onClick={save}>
            <Check />
            {saved ? '已保存' : '保存更改'}
          </button>
        </div>
      </div>
      <h4>常规</h4>
      <section className="panel">
        <Row label="界面外观">
          <div className="segments">
            {(['system', 'light', 'dark'] as const).map((mode, i) => (
              <button
                className={form.theme === mode ? 'active' : ''}
                key={mode}
                onClick={() => change('theme', mode)}
              >
                {['跟随系统', '浅色', '深色'][i]}
              </button>
            ))}
          </div>
        </Row>
        <Row label="默认硬件">
          <select
            value={form.gpu}
            onChange={(e) => change('gpu', e.target.value as Settings['gpu'])}
          >
            {hardware.map((g) => (
              <option key={g}>{g}</option>
            ))}
          </select>
        </Row>
        <Row label="启动后自动打开浏览器">
          <Switch
            label="自动打开浏览器"
            value={form.autoOpen}
            onChange={(val) => change('autoOpen', val)}
          />
        </Row>
      </section>
      {appIds.map((id) => {
        const Panel = appViews[id].Preferences
        return (
          <Panel key={id + resetCount} settings={form} change={(next) => change('apps', next)} />
        )
      })}
      <h4>模型下载</h4>
      <section className="panel">
        <Row
          label="Civitai API Key"
          hint={
            key === ''
              ? '保存后移除密钥'
              : s.keyMode === 'stored'
                ? '已使用系统加密保存'
                : s.keyMode === 'memory'
                  ? '系统加密不可用，仅本次运行有效'
                  : '可选，用于 .com 和 .red 站点'
          }
        >
          <div className="flex gap-2 items-center">
            <KeyRound size={16} />
            <input
              type="password"
              autoComplete="new-password"
              placeholder={s.keyMode === 'none' ? '输入 API Key' : '输入新密钥替换'}
              value={key ?? ''}
              onChange={(e) => {
                setKey(e.target.value || undefined)
                setSaved(false)
              }}
            />
            {s.keyMode !== 'none' && (
              <button
                title="移除密钥"
                className="icon"
                onClick={() => {
                  setKey('')
                  setSaved(false)
                }}
              >
                <Trash2 />
              </button>
            )}
          </div>
        </Row>
        <Row label="默认模型目录" hint="无法识别模型类型时使用。">
          <input
            list="folders"
            value={form.defaultFolder}
            onChange={(e) => change('defaultFolder', e.target.value)}
          />
        </Row>
        <Row label="Civitai 备用代理" hint="优先直连，失败时尝试此 HTTP 代理。">
          {field('proxy', '留空禁用')}
        </Row>
      </section>
      <h4>运行环境</h4>
      <section className="panel">
        <Row label="Colab CLI 路径" hint="留空自动查找，支持可执行文件的绝对路径。">
          {field('cli', 'colab')}
        </Row>
        <Row label="Google Drive 项目目录" hint="在“我的云端硬盘”下创建。更改不会搬移已有文件。">
          {field('driveFolder')}
        </Row>
        <Row label="应用数据" hint={s.home}>
          <button className="btn" onClick={() => run({ type: 'openFolder' })}>
            <FolderOpen />
            打开目录
          </button>
        </Row>
      </section>
      <p className="hint">
        Colab Studio {s.appVersion} · 已缓存 {s.modelCount}{' '}
        条模型记录。关闭窗口时，有运行中的实例会先询问是否停止。
      </p>
    </div>
  )
}

export function Logs({ state: s, run, initialInstance }: Props & { initialInstance?: string }) {
  const [instance, selectInstance] = useState(initialInstance || '')
  const options = new Set([
    ...Object.keys(s.instances),
    ...s.logs.flatMap((l) => (l.instance ? [l.instance] : []))
  ])
  if (instance) options.add(instance)
  const [search, setSearch] = useState(''),
    [area, setArea] = useState('全部'),
    [copied, setCopied] = useState(false)
  const rows = s.logs
    .filter(
      (l) =>
        (!instance || l.instance === instance) &&
        (area === '全部' || l.area === area || (area === '错误' && l.level === 'error')) &&
        l.text.toLowerCase().includes(search.toLowerCase())
    )
    .reverse()
  const date = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false })
  return (
    <>
      <div className="row pageHeading">
        <div>
          <h2>运行日志</h2>
          <p>最近 400 条事件 · 最新在前</p>
        </div>
        <div className="flex gap-2">
          <button
            className="btn"
            disabled={!rows.length}
            onClick={async () => {
              await navigator.clipboard.writeText(
                rows.map((r) => [date(r.time), r.area, r.instance, r.text].join(' ')).join('\n')
              )
              setCopied(true)
              setTimeout(() => setCopied(false), 1500)
            }}
          >
            <Copy />
            {copied ? '已复制' : '复制'}
          </button>
          <button className="btn" onClick={() => run({ type: 'clearLogs' })}>
            <Trash2 />
            清空
          </button>
        </div>
      </div>
      <div className="filters">
        <div className="search">
          <Search />
          <input
            placeholder="搜索日志"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
        </div>
        <select
          className="logInstance"
          aria-label="筛选实例"
          value={instance}
          onChange={(e) => selectInstance(e.target.value)}
        >
          <option value="">所有实例</option>
          {Array.from(options, (id) => (
            <option key={id} value={id}>
              {s.instances[id] ? instanceTitle(s.instances[id]) : id}
            </option>
          ))}
        </select>
        <select value={area} onChange={(e) => setArea(e.target.value)}>
          {['全部', '实例', '下载', ...appIds.map((id) => apps[id].name), '系统', '错误'].map(
            (a) => (
              <option key={a}>{a}</option>
            )
          )}
        </select>
      </div>
      <div className="panel logs">
        {rows.map((l, i) => (
          <div className={'log ' + l.level} key={i}>
            <time>{date(l.time)}</time>
            <span>{l.area}</span>
            <p>
              {l.instance && (
                <span className="logTag" title={l.instance}>
                  #{l.instance.slice(-6)}
                </span>
              )}
              {l.text}
            </p>
          </div>
        ))}
        {!rows.length && <div className="empty">暂无匹配的日志</div>}
      </div>
    </>
  )
}
