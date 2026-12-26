import type { ComponentType } from 'react'
import { apps, isComfyVersion, type AppId } from '../../shared/apps'
import { hardwareLabel, type GPU, type Settings, type InstanceInfo } from '../../shared/types'
import { ComfyPreferences, ComfyVersionPicker } from './ComfyPreferences'

interface AppView {
  Preferences: ComponentType<{ settings: Settings; change: (apps: Settings['apps']) => void }>
  version?: {
    Picker: ComponentType<{ value: string; onChange: (version: string) => void }>
    get: (settings: Settings) => string
    valid: (version: string) => boolean
  }
  hardwareHints: Record<GPU, string>
  recoveryHint: string
  restartHint: string
  sharingHint?: string
  warning: (settings: Settings) => string | undefined
}

export const appViews: Record<AppId, AppView> = {
  comfyui: {
    Preferences: ComfyPreferences,
    version: {
      Picker: ComfyVersionPicker,
      get: (settings) => settings.apps.comfyui.version,
      valid: isComfyVersion
    },
    hardwareHints: {
      CPU: '浏览与调试',
      T4: '轻量生成',
      L4: '日常生图',
      A100: '大型模型',
      G4: '视频生成'
    },
    recoveryHint: '可尝试重连，或在调整节点设置后重启 ComfyUI。',
    sharingHint: '各实例共享模型、工作流和自定义节点，输出文件分目录保存。',
    restartHint: '重启将应用已保存的节点设置，就绪后请刷新画布。',
    warning: (settings) =>
      settings.apps.comfyui.customNodes
        ? '将加载云盘中的自定义节点。请确认扩展可信，它们可访问整个 Drive。'
        : undefined
  }
}

export function instanceTitle(info: InstanceInfo) {
  const { label, id, appId } = info
  return [label || apps[appId as AppId].name, hardwareLabel(info), '#' + id.slice(-6)].join(' · ')
}
