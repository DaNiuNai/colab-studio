import { useState } from 'react'
import { ChevronDown, Cloud, LoaderCircle, Square } from 'lucide-react'
import type { AccountInstance } from '../../shared/types'
import { memoryLabel } from './apps'
import { Modal, type Props } from './components/ui'

export function ExternalInstance({ item, state, run }: Props & { item: AccountInstance }) {
  const [expanded, expand] = useState(false)
  const [confirming, confirm] = useState(false)
  const { endpoint, hardware, name, variant, shape } = item
  const title = name || '未命名实例'
  const stopping = state.stoppingExternal === endpoint
  const disabled =
    state.refreshing || !!state.stoppingExternal || !!state.sessionsError || state.closing
  const memory = memoryLabel(shape)
  const details = (
    <dl className="instanceDetails">
      <div className="col-span-2">
        <dt>实例端点</dt>
        <dd>{endpoint}</dd>
      </div>
      <div>
        <dt>硬件</dt>
        <dd>
          {hardware} · {memory}
        </dd>
      </div>
      <div>
        <dt>实例类型</dt>
        <dd>{variant === 'DEFAULT' ? 'CPU' : variant}</dd>
      </div>
      <div className="col-span-2">
        <dt>CLI 名称</dt>
        <dd>{name || '本机没有名称'}</dd>
      </div>
    </dl>
  )
  return (
    <section
      className="panel instanceCard"
      aria-label={title + ' · ' + endpoint}
      data-external={endpoint}
    >
      <div className="row instanceMain">
        <button
          className="instanceIdentity"
          aria-expanded={expanded}
          title={title + ' · ' + endpoint}
          onClick={() => expand(!expanded)}
        >
          <span className="deviceTile text-[var(--accent)]">
            <Cloud size={24} />
          </span>
          <span className="min-w-0">
            <span className="instanceName">
              <strong className="truncate">{title}</strong>
              <span
                className={
                  'status ' + (stopping ? 'pending' : state.sessionsError ? 'attention' : 'live')
                }
              >
                {stopping ? <LoaderCircle className="spin" /> : <i />}
                {stopping ? '停止中' : state.sessionsError ? '待刷新' : '运行中'}
              </span>
              <span className="downloadFlag">外部实例</span>
            </span>
            <small className="instanceMeta truncate">
              {hardware} · {memory} · <span>{endpoint}</span>
            </small>
          </span>
        </button>
        <div className="instanceActions">
          <button
            className="icon stopInstance"
            aria-label="停止外部实例"
            title={state.sessionsError ? '请先刷新实例列表' : '停止外部实例 · ' + endpoint}
            disabled={disabled}
            onClick={() => confirm(true)}
          >
            <Square />
          </button>
          <span className="vert" />
          <button
            className="icon detailsToggle"
            aria-label={expanded ? '收起详情' : '实例详情'}
            aria-expanded={expanded}
            onClick={() => expand(!expanded)}
          >
            <ChevronDown />
          </button>
        </div>
      </div>
      {expanded && (
        <>
          {details}
          <p className="desc">
            此实例由其他入口创建。退出 Colab Studio 时会保留它，仍可能继续计费。
          </p>
        </>
      )}
      {confirming && (
        <Modal
          title="停止外部实例？"
          hint="请核对实例端点，确认其他设备或笔记本上的工作已保存。"
          close={() => confirm(false)}
        >
          {details}
          <div className="note">
            将立即中断此实例上的所有任务并释放资源。无法先同步 Google Drive，未保存的数据可能丢失。
          </div>
          <div className="actions">
            <button className="btn" onClick={() => confirm(false)}>
              取消
            </button>
            <button
              className="btn dangerFill"
              disabled={disabled}
              onClick={() => {
                confirm(false)
                void run({ type: 'stopExternal', endpoint })
              }}
            >
              确认停止
            </button>
          </div>
        </Modal>
      )}
    </section>
  )
}
