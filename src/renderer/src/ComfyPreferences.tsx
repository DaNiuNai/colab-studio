import type { Settings } from '../../shared/types'
import { Row, Switch } from './components/ui'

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
          hint="扩展保存在云盘项目的 custom_nodes 目录。第三方代码可以访问整个已挂载的 Drive，请只安装可信扩展。"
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
        <Row label="ComfyUI 版本" hint="更改版本仅在新建实例时生效。">
          <input value={form.version} onChange={(e) => update({ version: e.target.value })} />
        </Row>
        <Row label="本地端口" hint="端口占用时自动分配空闲端口。">
          <input value={form.port} onChange={(e) => update({ port: Number(e.target.value) })} />
        </Row>
      </section>
    </>
  )
}
