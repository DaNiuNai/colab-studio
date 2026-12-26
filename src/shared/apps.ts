export const apps = {
  comfyui: {
    name: 'ComfyUI',
    singlePerProject: false,
    interruptHint: '未完成的生成会中断，请先在 ComfyUI 中保存工作流。'
  },
  aitoolkit: {
    name: 'AI Toolkit',
    singlePerProject: true,
    interruptHint: '请先在 AI Toolkit 中停止训练，等待检查点保存完成，以免丢失进度。'
  }
}

export type AppId = keyof typeof apps
export const appIds = Object.keys(apps) as AppId[]

export const comfyVersionTag = /^v\d+\.\d+\.\d+$/
export const isComfyVersion = (value: string) => value === 'latest' || comfyVersionTag.test(value)
export const toolkitVersion = 'v0.14.8'
export const outputPath = /^(?:(?:comfyui\/)?output\/[a-zA-Z0-9_-]+|ai-toolkit\/output)$/

export const appDefaults = {
  comfyui: {
    port: 8188,
    version: 'v0.49.0',
    customNodes: false,
    manager: true,
    restoreDeps: true,
    disablePartnerNodes: true
  },
  aitoolkit: { port: 8675 }
} satisfies Record<AppId, { port: number } & Record<string, unknown>>
