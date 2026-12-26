import { useEffect, useState } from 'react'
import { LoaderCircle, RefreshCw } from 'lucide-react'
import { appDefaults, isComfyVersion } from '../../shared/apps'
import type { Settings } from '../../shared/types'
import { Row, Switch } from './components/ui'

export function ComfyVersionPicker({
  value,
  onChange
}: {
  value: string
  onChange: (version: string) => void
}) {
  const [initial] = useState(value)
  const [manual, setManual] = useState(false)
  const [versions, setVersions] = useState<string[]>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    window.studio.comfyVersions().then(
      (tags) => {
        if (active) setVersions(tags)
      },
      () => {
        if (active) setVersions([])
      }
    )
    return () => {
      active = false
    }
  }, [attempt])

  const tags = new Set(versions)
  if (initial !== 'latest') tags.add(initial)
  if (!manual && value !== 'latest') tags.add(value)
  if (!versions?.length) tags.add(appDefaults.comfyui.version)
  const invalid = manual && !isComfyVersion(value)
  return (
    <div className="versionPicker">
      <div className="flex items-center gap-2">
        <select
          aria-label="ComfyUI 版本"
          value={manual ? 'manual' : value}
          onChange={(event) => {
            const next = event.target.value
            setManual(next === 'manual')
            onChange(next === 'manual' ? '' : next)
          }}
        >
          <option value="latest">最新版（正式版）</option>
          <option value="manual">手动输入</option>
          {Array.from(tags, (tag) => (
            <option key={tag} value={tag}>
              {tag}
            </option>
          ))}
        </select>
        {manual && (
          <input
            aria-label="ComfyUI 版本号"
            aria-invalid={invalid}
            placeholder="v0.49.0"
            value={value}
            onChange={(event) => onChange(event.target.value.trim())}
          />
        )}
        {!versions && <LoaderCircle aria-label="正在获取版本列表" className="spin" />}
      </div>
      {invalid && <div className="textError">请输入版本号，例如 v0.49.0</div>}
      {versions?.length === 0 && (
        <button
          type="button"
          className="link"
          onClick={() => {
            setVersions(undefined)
            retry(attempt + 1)
          }}
        >
          <RefreshCw />
          版本列表加载失败，重试
        </button>
      )}
    </div>
  )
}

export function ComfyPreferences({
  settings,
  change
}: {
  settings: Settings
  change: (apps: Settings['apps']) => void
}) {
  const form = settings.apps.comfyui
  const update = (values: Partial<typeof form>) =>
    change({ ...settings.apps, comfyui: { ...form, ...values } })
  return (
    <>
      <h4>ComfyUI 节点 · 启动或重启后生效</h4>
      <section className="panel">
        <Row
          label="启用自定义节点"
          hint="扩展保存在云盘项目的 comfyui/custom_nodes 目录。第三方代码可以访问整个已挂载的 Drive，请只安装可信扩展。"
        >
          <Switch
            label="启用自定义节点"
            value={form.customNodes}
            onChange={(v) => update({ customNodes: v })}
          />
        </Row>
        {form.customNodes && (
          <>
            <Row label="启用 ComfyUI Manager" hint="在画布中查找、安装和管理扩展。">
              <Switch
                label="启用 ComfyUI Manager"
                value={form.manager}
                onChange={(v) => update({ manager: v })}
              />
            </Row>
            <Row
              label="自动恢复扩展依赖"
              hint="按扩展的 requirements.txt 或 pyproject.toml 安装 Python 依赖，可能延长启动时间。"
            >
              <Switch
                label="自动恢复扩展依赖"
                value={form.restoreDeps}
                onChange={(v) => update({ restoreDeps: v })}
              />
            </Row>
          </>
        )}
        <Row label="禁用付费 API 节点" hint="关闭此开关后，使用合作方节点可能产生额外费用。">
          <Switch
            label="禁用付费 API 节点"
            value={form.disablePartnerNodes}
            onChange={(v) => update({ disablePartnerNodes: v })}
          />
        </Row>
      </section>
      <h4>ComfyUI 运行环境</h4>
      <section className="panel">
        <Row label="默认 ComfyUI 版本" hint="新建实例时可单独选择。重启会沿用该实例的版本。">
          <ComfyVersionPicker value={form.version} onChange={(version) => update({ version })} />
        </Row>
        <Row label="本地端口" hint="端口占用时自动分配空闲端口。">
          <input value={form.port} onChange={(e) => update({ port: Number(e.target.value) })} />
        </Row>
      </section>
    </>
  )
}
