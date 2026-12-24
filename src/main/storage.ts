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
import { hardware, defaults, type Settings } from '../shared/types'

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
export function checkPath(folder: string, name: string): void {
  const dirs = folder.split('/')
  if (!dirs.every(part) || !part(name) || ['models', 'comfy-colab'].includes(dirs[0].toLowerCase()))
    throw Error('请输入 models 下的相对目录和独立文件名，不要包含 models/、隐藏路径或 ..。')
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
  port: z.number().int().min(1024).max(65535),
  driveFolder: z.string().refine(part),
  version: z.string().regex(/^v\d+\.\d+\.\d+$/),
  customNodes: z.boolean(),
  manager: z.boolean(),
  restoreDeps: z.boolean(),
  disablePartnerNodes: z.boolean(),
  reuse: z.boolean(),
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
    return configSchema.parse({ ...defaults, ...this.read('settings.json', {}) })
  }
  write(file: string, data: unknown): void {
    const dest = join(this.root, file),
      tmp = dest + '.new'
    writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 })
    renameSync(tmp, dest)
  }
}
