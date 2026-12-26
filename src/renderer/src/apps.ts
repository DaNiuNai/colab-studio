import type { ComponentType } from 'react'
import { apps, isComfyVersion, toolkitVersion, type AppId } from '../../shared/apps'
import { hardwareLabel, type GPU, type Settings, type InstanceInfo } from '../../shared/types'
import { ComfyPreferences, ComfyVersionPicker } from './ComfyPreferences'
import { ToolkitPreferences } from './ToolkitPreferences'

interface AppView {
  Preferences: ComponentType<{ settings: Settings; change: (apps: Settings['apps']) => void }>
  version?: {
    Picker: ComponentType<{ value: string; onChange: (version: string) => void }>
    get: (settings: Settings) => string
    valid: (version: string) => boolean
  }
  hardwareHints: Record<GPU, string>
  labelExample: string
  recoveryHint: string
  restartHint: string
  sharingHint?: string
  warning: (settings: Settings) => string | undefined
}

export const appViews: Record<AppId, AppView> = {
  comfyui: {
    Preferences: ComfyPreferences,
    labelExample: '分镜草稿',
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
    sharingHint:
      'ComfyUI 数据保存在项目的 comfyui/ 下。各实例共享模型、工作流和节点，输出分目录保存。',
    restartHint: '重启将应用已保存的节点设置，就绪后请刷新画布。',
    warning: (settings) =>
      settings.apps.comfyui.customNodes
        ? '将加载云盘中的自定义节点。请确认扩展可信，它们可访问整个 Drive。'
        : undefined
  },
  aitoolkit: {
    Preferences: ToolkitPreferences,
    labelExample: '风格 LoRA 训练',
    hardwareHints: {
      CPU: '整理数据集',
      T4: '小模型训练',
      L4: 'LoRA 训练',
      A100: '大模型训练',
      G4: '视频模型训练'
    },
    sharingHint: `AI Toolkit ${toolkitVersion} · 数据集、输出和任务记录保存在云盘项目的 ai-toolkit/ 下，每个项目限一台。`,
    recoveryHint: '请先尝试重连，避免中断训练。若界面无响应，可重启 AI Toolkit。',
    restartHint: '重启后请刷新训练页面，确认任务状态。',
    warning: () => undefined
  }
}

export function memoryLabel(shape: string) {
  return shape === 'High-RAM' ? '高内存' : shape === 'Standard' ? '标准内存' : shape
}

export function instanceTitle(info: InstanceInfo) {
  const { label, id, appId } = info
  return [label || apps[appId as AppId].name, hardwareLabel(info), '#' + id.slice(-6)].join(' · ')
}
