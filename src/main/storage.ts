import {
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
  existsSync,
  readdirSync,
  rmSync
} from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { hardware, defaults, sessionStages, type Session, type Settings } from '../shared/types'
import { appIds, outputPath } from '../shared/apps'
import { appSchemas, type Application } from './apps'

export function part(s: string): boolean {
  return (
    !!s &&
    s.trim() === s &&
    !s.startsWith('.') &&
    !s.endsWith('.') &&
    !/[\\/\p{Cc}\p{Cf}]/u.test(s) &&
    Buffer.byteLength(s) <= 255
  )
}
export function checkPath(
  folder: string,
  name: string,
  destination: 'model' | 'file' = 'model'
): void {
  const dirs = destination === 'file' && !folder ? [] : folder.split('/')
  if (!dirs.every(part) || !part(name))
    throw Error('请输入相对目录和独立文件名，不要包含隐藏路径或 ..。')
  if (destination === 'file' && /^(?:comfyui\/)?metadata(?:\/|$)/i.test([...dirs, name].join('/')))
    throw Error('请勿在模型索引目录中下载普通文件。')
  if (
    destination === 'model' &&
    ['models', 'comfyui', defaults.driveFolder.toLowerCase(), 'comfy-colab'].includes(
      dirs[0].toLowerCase()
    )
  )
    throw Error('请从 comfyui/models 的下一级开始填写，例如 loras 或 loras/风格。')
}
export const configSchema = z.object({
  theme: z.enum(['light', 'dark', 'system']),
  gpu: z.enum(hardware),
  autoOpen: z.boolean(),
  cli: z
    .string()
    .trim()
    .max(1024)
    .refine((v) => !/[\r\n\0]/.test(v)),
  driveFolder: z.string().refine(part),
  apps: z.object(appSchemas),
  proxy: z.string().refine((v) => {
    if (!v) return true
    try {
      const u = new URL(v)
      return (
        u.protocol === 'http:' &&
        !u.username &&
        !u.password &&
        u.pathname === '/' &&
        !u.search &&
        !u.hash
      )
    } catch {
      return false
    }
  }),
  defaultFolder: z.string().refine((v) => {
    try {
      checkPath(v, 'model')
      return true
    } catch {
      return false
    }
  })
})

export const labelSchema = z
  .string()
  .trim()
  .max(32)
  .regex(/^[^\p{Cc}\p{Cf}]*$/u)
  .optional()
const sessionSchema = z.object({
  name: z.string(),
  gpu: z.enum(hardware),
  highMem: z.boolean().optional(),
  since: z.number(),
  folder: z.string().refine(part),
  mounted: z.boolean(),
  stage: z.enum(sessionStages).optional(),
  endpoint: z
    .string()
    .regex(/^[a-zA-Z0-9][\w.-]{0,254}$/)
    .optional(),
  output: z.string().regex(outputPath).optional()
})
const sessionsSchema = z.object({
  instances: z
    .array(z.object({ appId: z.string(), label: labelSchema, session: z.unknown() }))
    .default([]),
  canvas: z.unknown().optional(),
  apps: z.record(z.string(), z.unknown()).default({}),
  cpu: sessionSchema.extend({ name: z.string().regex(/^comfy-dl-[0-9a-f]{16}$/) }).optional()
})

export class Store {
  temp: string
  constructor(public root: string) {
    this.temp = join(root, 'tmp')
    for (const dir of [root, this.temp, join(root, 'logs'), join(root, 'cache')])
      mkdirSync(dir, { recursive: true, mode: 0o700 })
  }
  clearTemp(): void {
    for (const entry of readdirSync(this.temp))
      if (/^(run-[0-9a-f-]{36}|[0-9a-f-]{36}\.txt)$/.test(entry))
        rmSync(join(this.temp, entry), { recursive: true, force: true })
  }
  runFolder(): string {
    const path = join(this.temp, 'run-' + randomUUID())
    mkdirSync(path, { mode: 0o700 })
    return path
  }
  read<T>(file: string, fallback: T): T {
    const path = join(this.root, file)
    if (!existsSync(path)) return fallback
    try {
      return JSON.parse(readFileSync(path, 'utf8'))
    } catch {
      throw Error('无法读取 ' + path + '，请先修复 JSON 文件。')
    }
  }
  settings(): Settings {
    const raw = this.read<Partial<Settings>>('settings.json', {})
    // Earlier versions stored ComfyUI preferences at the top level.
    const apps = Object.fromEntries(
      appIds.map((id) => [
        id,
        { ...defaults.apps[id], ...(raw.apps?.[id] ?? (id === 'comfyui' ? raw : {})) }
      ])
    )
    return configSchema.parse({ ...defaults, ...raw, apps })
  }
  sessions(definitions: Record<string, Application>) {
    const { canvas, apps, cpu, instances } = sessionsSchema.parse(this.read('sessions.json', {}))
    if (canvas !== undefined) {
      if (Object.hasOwn(apps, 'comfyui'))
        throw Error('存在重复的 ComfyUI 会话，请核对 sessions.json。')
      apps.comfyui = canvas
    }
    for (const [appId, session] of Object.entries(apps)) instances.push({ appId, session })
    const seen = new Set<string>()
    const owned = instances.map(({ appId, label, session: raw }) => {
      if (!Object.hasOwn(definitions, appId))
        throw Error('会话所属应用未注册，请核对 sessions.json。')
      const app = definitions[appId]
      const session: Session = sessionSchema
        .extend({
          name: z
            .string()
            .regex(/^[a-z][a-z0-9]*-[0-9a-f]{16}$/)
            .startsWith(app.sessionPrefix + '-'),
          version: (app.version ?? z.never()).optional()
        })
        .parse(raw)
      if (seen.has(session.name)) throw Error('存在重复的实例记录，请核对 sessions.json。')
      seen.add(session.name)
      return { appId, ...(label && { label }), session }
    })
    return { owned, cpu }
  }
  write(file: string, data: unknown): void {
    const dest = join(this.root, file),
      tmp = dest + '.new'
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, dest)
  }
}
