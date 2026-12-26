import { z } from 'zod'
import { apps, comfyVersionTag, isComfyVersion, toolkitVersion, type AppId } from '../shared/apps'
import type { Resources, Session, Settings } from '../shared/types'
import { latestComfyVersion } from './comfyVersions'

// Only built-in definitions can select cloud scripts, SSH destinations and probes.
export interface Application {
  name: string
  sessionPrefix: string
  script: string
  timeoutSeconds?: number
  remotePort: number
  preferences: (settings: Settings) => { port: number; version?: string }
  version?: z.ZodString
  latestVersion?: (signal: AbortSignal) => Promise<string>
  launchOptions: (session: Session, settings: Settings, restart: boolean) => object
  probe: (port: number) => Promise<unknown>
  stats?: (port: number) => Promise<Resources>
  warning?: (line: string) => string | undefined
}

const port = z.number().int().min(1024).max(65535)
export const appSchemas = {
  comfyui: z.object({
    port,
    version: z.string().refine(isComfyVersion),
    customNodes: z.boolean(),
    manager: z.boolean(),
    restoreDeps: z.boolean(),
    disablePartnerNodes: z.boolean()
  }),
  aitoolkit: z.object({ port })
} satisfies Record<AppId, z.ZodObject>

async function comfyStats(port: number): Promise<Resources> {
  const resp = await fetch(`http://127.0.0.1:${port}/system_stats`, {
    signal: AbortSignal.timeout(3300),
    redirect: 'error'
  })
  const { devices, system } = await resp.json()
  if (!resp.ok || !devices?.length || !system) throw Error('未收到 ComfyUI 设备信息。')
  const d = devices[0]
  return {
    gpu: d.name?.split(' : ')[1] || d.name,
    free: d.vram_free,
    total: d.vram_total,
    ram: system.ram_total,
    ramFree: system.ram_free
  }
}

async function toolkitApi(port: number, endpoint: 'queue' | 'gpu' | 'cpu') {
  const response = await fetch(`http://127.0.0.1:${port}/api/${endpoint}`, {
    signal: AbortSignal.timeout(3300),
    redirect: 'error'
  })
  if (!response.ok) throw Error('AI Toolkit 接口未就绪。')
  return response.json()
}

async function toolkitStats(port: number): Promise<Resources> {
  const [gpuInfo, cpu] = await Promise.all([toolkitApi(port, 'gpu'), toolkitApi(port, 'cpu')])
  const gpu = gpuInfo.gpus?.[0]
  const mib = 1024 ** 2
  if (!cpu.totalMemory || !Array.isArray(gpuInfo.gpus)) throw Error('未收到 AI Toolkit 设备信息。')
  return {
    gpu: gpu?.name || cpu.name,
    free: (gpu?.memory.free ?? 0) * mib,
    total: (gpu?.memory.total ?? 0) * mib,
    ram: cpu.totalMemory * mib,
    ramFree: cpu.availableMemory * mib
  }
}

export const applications = {
  comfyui: {
    name: apps.comfyui.name,
    sessionPrefix: 'comfy',
    script: 'comfyui',
    remotePort: 8188,
    preferences: (settings) => settings.apps.comfyui,
    version: z.string().regex(comfyVersionTag),
    latestVersion: latestComfyVersion,
    launchOptions(session, settings, restart) {
      const { customNodes, manager, restoreDeps, disablePartnerNodes } = settings.apps.comfyui
      return {
        gpu: session.gpu,
        project: session.folder,
        version: session.version,
        restart,
        custom_nodes: customNodes,
        manager: customNodes && manager,
        restore_deps: customNodes && restoreDeps,
        disable_partner_nodes: disablePartnerNodes
      }
    },
    probe: comfyStats,
    stats: comfyStats,
    warning: (line) => line.match(/^STUDIO_NODE_WARNING (.+)$/)?.[1]
  },
  aitoolkit: {
    name: apps.aitoolkit.name,
    sessionPrefix: 'aitk',
    script: 'ai_toolkit',
    timeoutSeconds: 2400,
    remotePort: 8675,
    preferences: (settings) => ({ ...settings.apps.aitoolkit, version: toolkitVersion }),
    version: z.string().refine((value) => value === toolkitVersion),
    launchOptions: (session, _settings, restart) => ({
      gpu: session.gpu,
      project: session.folder,
      instance: session.name,
      restart
    }),
    async probe(port) {
      const data = await toolkitApi(port, 'queue')
      if (!Array.isArray(data.queues)) throw Error('AI Toolkit 任务队列未就绪。')
    },
    stats: toolkitStats
  }
} satisfies Record<AppId, Application>
