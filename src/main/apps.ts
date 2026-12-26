import { z } from 'zod'
import { apps, comfyVersionTag, isComfyVersion, type AppId } from '../shared/apps'
import type { Resources, Session, Settings } from '../shared/types'
import { latestComfyVersion } from './comfyVersions'

// Only built-in definitions can select cloud scripts, SSH destinations and probes.
export interface Application {
  name: string
  sessionPrefix: string
  script: string
  remotePort: number
  preferences: (settings: Settings) => { port: number; version?: string }
  version?: z.ZodString
  latestVersion?: (signal: AbortSignal) => Promise<string>
  launchOptions: (session: Session, settings: Settings, restart: boolean) => object
  probe: (port: number) => Promise<unknown>
  stats?: (port: number) => Promise<Resources>
  warning?: (line: string) => string | undefined
}

export const appSchemas = {
  comfyui: z.object({
    port: z.number().int().min(1024).max(65535),
    version: z.string().refine(isComfyVersion),
    customNodes: z.boolean(),
    manager: z.boolean(),
    restoreDeps: z.boolean(),
    disablePartnerNodes: z.boolean()
  })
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
  }
} satisfies Record<AppId, Application>
