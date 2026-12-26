import { useState } from 'react'
import { Check, Coins, Play } from 'lucide-react'
import { appIds, apps, type AppId } from '../../shared/apps'
import { hardware, projectConflict, supportsHighMem, type GPU } from '../../shared/types'
import { appViews } from './apps'
import { Device, DriveLogo } from './components/Artwork'
import { Modal, Switch, type Props } from './components/ui'

// Reference CU/h (December 2026, older CPU estimates). The CLI only reports a combined live rate.
const specs: Record<GPU, { label: string; rate: number; highMemRate?: number }> = {
  CPU: { label: '通用计算', rate: 0.07, highMemRate: 0.24 },
  T4: { label: '16 GB', rate: 1.32, highMemRate: 2.17 },
  L4: { label: '24 GB', rate: 2.73 },
  A100: { label: '40 / 80 GB', rate: 9.59, highMemRate: 13.1 },
  G4: { label: '96 GB', rate: 12.35 }
}

function estimatedTime(balance: number | undefined, rate: number) {
  if (balance === undefined) return '时长未知'
  if (balance <= 0) return '可用 0 小时'
  const hours = balance / rate
  if (hours >= 1) return `约 ${hours.toFixed(1)} 小时`
  const minutes = Math.floor(hours * 60)
  return minutes ? `约 ${minutes} 分钟` : '不足 1 分钟'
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
  const balance =
    state.accountError || !Number.isFinite(state.usage?.balance) ? undefined : state.usage?.balance
  const warning = view.warning(state.settings)
  const conflict = projectConflict(state, appId)
  const count =
    Object.values(state.instances).filter((row) => row.phase !== 'idle' && row.listed !== false)
      .length + state.externalInstances.length

  async function start() {
    if (pending || invalidVersion || conflict) return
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
      hint="每台实例独立计费。可用时长按当前余额和单台参考费率估算，实际消耗以 Colab 为准。"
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
              placeholder={'例如，' + view.labelExample}
              maxLength={32}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
        </div>
        <div className="row hardwareHeader">
          <div className="flex items-center gap-4">
            <h3>运行硬件</h3>
            <span className="hwBalance">
              <Coins />
              {balance !== undefined
                ? `余额 ${balance.toFixed(2)} CU`
                : state.refreshing
                  ? '正在查询余额…'
                  : '余额暂不可用'}
            </span>
          </div>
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
          {hardware.map((item) => {
            const spec = specs[item]
            const rate = highMem ? (spec.highMemRate ?? spec.rate) : spec.rate
            return (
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
                <span className="hwSpec">{spec.label}</span>
                <span className="hwDesc">{view.hardwareHints[item]}</span>
                <span className="hwCost">
                  <span>
                    <strong>{rate.toFixed(2)}</strong> CU/h
                  </span>
                  <span>{estimatedTime(balance, rate)}</span>
                </span>
              </button>
            )
          })}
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
            {conflict ? (
              <p role="alert" className="textError">
                {conflict}
              </p>
            ) : (
              count > 0 && <p>已有 {count} 个实例，启动新实例不会停止它们。</p>
            )}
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
          disabled={pending || state.closing || invalidVersion || !!conflict}
          onClick={start}
        >
          <Play fill="currentColor" />
          确认启动 {gpu} {highMem && '高内存'}实例
        </button>
      </div>
    </Modal>
  )
}
