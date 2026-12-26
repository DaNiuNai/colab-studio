import { useState } from 'react'
import { Check, Play } from 'lucide-react'
import { appIds, apps, type AppId } from '../../shared/apps'
import { hardware, supportsHighMem, type GPU } from '../../shared/types'
import { appViews } from './apps'
import { Device, DriveLogo } from './components/Artwork'
import { Modal, Switch, type Props } from './components/ui'

const specs: Record<GPU, string> = {
  CPU: '通用计算',
  T4: '16 GB',
  L4: '24 GB',
  A100: '40 / 80 GB',
  G4: '96 GB'
}

export function NewInstance({
  state,
  run,
  close,
  onCreated
}: Props & { close: () => void; onCreated: () => void }) {
  const [appId, select] = useState<AppId>(appIds[0])
  const [version, setVersion] = useState(() => appViews[appId].version?.get(state.settings))
  const [label, setLabel] = useState('')
  const [gpu, pick] = useState(state.settings.gpu)
  const [highMem, setHighMem] = useState(false)
  const [auto, toggle] = useState(state.settings.autoOpen)
  const [pending, setPending] = useState(false)
  const view = appViews[appId]
  const invalidVersion = view.version && !view.version.valid(version ?? '')
  const canSelectMemory = supportsHighMem(gpu)
  const warning = view.warning(state.settings)
  const count = Object.values(state.instances).filter((row) => row.phase !== 'idle').length

  async function start() {
    if (pending || invalidVersion) return
    setPending(true)
    if (
      await run({
        type: 'start',
        appId,
        version,
        gpu,
        highMem,
        autoOpen: auto,
        label: label.trim()
      })
    ) {
      onCreated()
      close()
    } else setPending(false)
  }
  return (
    <Modal
      title="新建实例"
      hint="选择应用、版本和硬件。每个实例独立运行，单独计费。"
      close={pending ? undefined : close}
      wide
    >
      <div className="instanceForm">
        <div className="instanceFields">
          <label className="field">
            应用
            <select
              aria-label="选择应用"
              value={appId}
              onChange={(e) => {
                const next = e.target.value as AppId
                select(next)
                setVersion(appViews[next].version?.get(state.settings))
              }}
            >
              {appIds.map((id) => (
                <option key={id} value={id}>
                  {apps[id].name}
                </option>
              ))}
            </select>
          </label>
          {view.version && version !== undefined && (
            <div className="field">
              应用版本
              <view.version.Picker key={appId} value={version} onChange={setVersion} />
            </div>
          )}
          <label className="field">
            实例名称（可选）
            <input
              placeholder="例如，分镜草稿"
              maxLength={32}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>
        <div className="row hardwareHeader">
          <h3>运行硬件</h3>
          <div className="flex items-center gap-4">
            <small>
              {canSelectMemory
                ? '申请更多系统内存，需 Colab Pro 或 Pro+'
                : `${gpu} 内存规格固定，仅 CPU、T4 和 A100 可切换`}
            </small>
            <label className="inlineInfo">
              <Switch
                label="高内存"
                value={highMem}
                onChange={setHighMem}
                disabled={!canSelectMemory}
              />
              高内存
            </label>
          </div>
        </div>
        <div className="hardware" role="radiogroup" aria-label="硬件选择">
          {hardware.map((item) => (
            <button
              key={item}
              role="radio"
              aria-checked={gpu === item}
              className={'hardwareCard ' + (gpu === item ? 'selected' : '')}
              onClick={() => {
                pick(item)
                if (!supportsHighMem(item)) setHighMem(false)
              }}
            >
              <span className="radio">{gpu === item && <Check size={11} strokeWidth={3} />}</span>
              <Device gpu={item} />
              <span className="hwName">{item}</span>
              <span className="hwSpec">{specs[item]}</span>
              <span className="hwDesc">{view.hardwareHints[item]}</span>
            </button>
          ))}
        </div>
        <div className="row instanceOptions">
          <div className="inlineInfo" title={'Google Drive · ' + state.settings.driveFolder}>
            <DriveLogo />
            <span className="truncate">{state.settings.driveFolder}</span>
          </div>
          <div className="inlineInfo shrink-0">
            <Switch label="自动打开浏览器" value={auto} onChange={toggle} />
            自动打开浏览器
          </div>
        </div>
        <div className="note">
          <div>
            {count > 0 && <p>已有 {count} 个实例，启动新实例不会停止它们。</p>}
            {view.sharingHint && <p>{view.sharingHint}</p>}
            <p>
              分配实例后开始计费，安装和空闲时间也会消耗计算单元。授权范围覆盖整个 Google Drive。
            </p>
            {warning && <p>{warning}</p>}
          </div>
        </div>
      </div>
      <div className="actions">
        <button className="btn" disabled={pending} onClick={close}>
          取消
        </button>
        <button
          className="btn primary"
          disabled={pending || state.closing || invalidVersion}
          onClick={start}
        >
          <Play fill="currentColor" />
          确认启动 {gpu} {highMem && '高内存'}实例
        </button>
      </div>
    </Modal>
  )
}
