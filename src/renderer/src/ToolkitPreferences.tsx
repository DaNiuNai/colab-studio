import { toolkitVersion } from '../../shared/apps'
import type { Settings } from '../../shared/types'
import { Row } from './components/ui'

export function ToolkitPreferences({
  settings,
  change
}: {
  settings: Settings
  change: (apps: Settings['apps']) => void
}) {
  return (
    <>
      <h4>AI Toolkit 运行环境 · {toolkitVersion}</h4>
      <section className="panel">
        <Row label="本地端口" hint="端口占用时自动分配空闲端口。">
          <input
            aria-label="AI Toolkit 本地端口"
            value={settings.apps.aitoolkit.port}
            onChange={(event) =>
              change({ ...settings.apps, aitoolkit: { port: Number(event.target.value) } })
            }
          />
        </Row>
        <Row
          label="训练数据"
          hint="数据集和输出分别保存在 datasets 和 output 下。换实例后可手动继续训练。"
        >
          <span className="truncate" title={settings.driveFolder + '/ai-toolkit/'}>
            {settings.driveFolder}/ai-toolkit/
          </span>
        </Row>
      </section>
    </>
  )
}
