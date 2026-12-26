export const apps = {
  comfyui: {
    name: 'ComfyUI',
    interruptHint: '未完成的生成会中断，请先在 ComfyUI 中保存工作流。'
  }
}

export type AppId = keyof typeof apps
export const appIds = Object.keys(apps) as AppId[]

export const comfyVersionTag = /^v\d+\.\d+\.\d+$/
export const isComfyVersion = (value: string) => value === 'latest' || comfyVersionTag.test(value)

export const appDefaults = {
  comfyui: {
    port: 8188,
    version: 'v0.49.0',
    customNodes: false,
    manager: true,
    restoreDeps: true,
    disablePartnerNodes: true
  }
} satisfies Record<AppId, { port: number } & Record<string, unknown>>
