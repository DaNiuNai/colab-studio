import { useState, type ReactNode } from 'react'
import { Check, Copy, FolderOpen, KeyRound, Search, Trash2 } from 'lucide-react'
import { hardware, type Settings } from '../../shared/types'
import { Switch, type Props } from './components/ui'

function Row({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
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
export function Preferences({ state: s, run }: Props) {
  const [form, setForm] = useState(s.settings)
  const [key, setKey] = useState<string | undefined>(),
    [saved, setSaved] = useState(false),
    [saving, setSaving] = useState(false)
  const field = (name: keyof Settings, placeholder = '') => (
    <input
      value={String(form[name])}
      placeholder={placeholder}
      onChange={(e) => change(name, name === 'port' ? Number(e.target.value) : e.target.value)}
    />
  )
  function change(name: keyof Settings, value: string | boolean | number) {
    setSaved(false)
    setForm({ ...form, [name]: value })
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
        <button className="btn primary" disabled={saving} onClick={save}>
          <Check />
          {saved ? '已保存' : '保存更改'}
        </button>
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
          <select value={form.gpu} onChange={(e) => change('gpu', e.target.value)}>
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
      <h4>ComfyUI 节点 · 启动或重启后生效</h4>
      <section className="panel">
        <Row
          label="启用自定义节点"
          hint="扩展保存在云盘项目的 custom_nodes 目录。第三方代码可以访问整个已挂载的 Drive，请只安装可信扩展。"
        >
          <Switch
            label="启用自定义节点"
            value={form.customNodes}
            onChange={(v) => change('customNodes', v)}
          />
        </Row>
        {form.customNodes && (
          <>
            <Row label="启用 ComfyUI Manager" hint="在画布中查找、安装和管理扩展。">
              <Switch
                label="启用 ComfyUI Manager"
                value={form.manager}
                onChange={(v) => change('manager', v)}
              />
            </Row>
            <Row
              label="自动恢复扩展依赖"
              hint="按扩展的 requirements.txt 或 pyproject.toml 安装 Python 依赖，可能延长启动时间。"
            >
              <Switch
                label="自动恢复扩展依赖"
                value={form.restoreDeps}
                onChange={(v) => change('restoreDeps', v)}
              />
            </Row>
          </>
        )}
        <Row label="禁用付费 API 节点" hint="关闭此开关后，使用合作方节点可能产生额外费用。">
          <Switch
            label="禁用付费 API 节点"
            value={form.disablePartnerNodes}
            onChange={(v) => change('disablePartnerNodes', v)}
          />
        </Row>
      </section>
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
        <Row label="优先复用画布实例" hint="关闭后，下载队列会单独申请 CPU。">
          <Switch
            label="优先复用画布实例"
            value={form.reuse}
            onChange={(v) => change('reuse', v)}
          />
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
        <Row label="ComfyUI 版本" hint="更改版本仅在新建实例时生效。">
          {field('version')}
        </Row>
        <Row label="本地端口" hint="端口占用时自动分配空闲端口。">
          {field('port')}
        </Row>
        <Row label="应用数据" hint={s.home}>
          <button className="btn" onClick={() => run({ type: 'openFolder' })}>
            <FolderOpen />
            打开目录
          </button>
        </Row>
      </section>
      <p className="hint">
        Colab Studio 0.1.0 · 已缓存 {s.modelCount}{' '}
        条模型记录。关闭窗口时，有运行中的实例会先询问是否停止。
      </p>
    </div>
  )
}

export function Logs({ state: s, run }: Props) {
  const [search, setSearch] = useState(''),
    [area, setArea] = useState('全部'),
    [copied, setCopied] = useState(false)
  const rows = s.logs
    .filter(
      (l) =>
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
                rows.map((r) => [date(r.time), r.area, r.text].join(' ')).join('\n')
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
        <select value={area} onChange={(e) => setArea(e.target.value)}>
          {['全部', '实例', '下载', 'ComfyUI', '系统', '错误'].map((a) => (
            <option key={a}>{a}</option>
          ))}
        </select>
      </div>
      <div className="panel logs">
        {rows.map((l, i) => (
          <div className={'log ' + l.level} key={i}>
            <time>{date(l.time)}</time>
            <span>{l.area}</span>
            <p>{l.text}</p>
          </div>
        ))}
        {!rows.length && <div className="empty">暂无匹配的日志</div>}
      </div>
    </>
  )
}
