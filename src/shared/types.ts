import { appDefaults, apps, type AppId } from './apps'

export const hardware = ['CPU', 'T4', 'L4', 'A100', 'G4'] as const
export type GPU = (typeof hardware)[number]
type RuntimeHardware = { gpu: GPU; highMem?: boolean }
export function supportsHighMem(gpu: GPU): boolean {
  return gpu === 'CPU' || gpu === 'T4' || gpu === 'A100'
}
export function hardwareLabel({ gpu, highMem }: RuntimeHardware): string {
  return highMem ? gpu + ' · 高内存' : gpu
}

export const folders = [
  'checkpoints',
  'diffusion_models',
  'text_encoders',
  'vae',
  'loras',
  'controlnet',
  'clip_vision',
  'upscale_models',
  'embeddings',
  'hypernetworks'
]
export const defaults = {
  theme: 'system' as 'system' | 'light' | 'dark',
  gpu: 'L4' as GPU,
  autoOpen: true,
  cli: '',
  driveFolder: 'ColabStudio',
  apps: appDefaults,
  proxy: 'http://127.0.0.1:10808',
  defaultFolder: 'checkpoints'
}
export type Settings = typeof defaults
export type Usage = { balance: number; rate: number; active: number; time: number }
export const sessionStages = [
  'creating',
  'mounting',
  'installing',
  'starting',
  'connecting',
  'ready',
  'restarting',
  'stopping'
] as const
export type Phase = (typeof sessionStages)[number] | 'idle' | 'waiting' | 'checking' | 'recovery'
export type Session = RuntimeHardware & {
  name: string
  since: number
  folder: string
  mounted: boolean
  stage?: (typeof sessionStages)[number]
  endpoint?: string
  version?: string
  output?: string
}
export type Resources = {
  gpu: string
  free: number
  total: number
  ram: number
  ramFree: number
  disk?: number
  diskFree?: number
}
export type ModelFile = {
  name: string
  folder: string
  fileId?: number
  bytes?: number
  sha?: string
  precision?: string
  linkedVae?: boolean
}
export type Version = {
  id?: number
  name: string
  base?: string
  words?: string[]
  files: ModelFile[]
}
export type Catalog = { source: string; title: string; versions: Version[] }
export type Selection = {
  destination?: 'model' | 'file'
  url: string
  version?: number
  file?: number
  folder: string
  name: string
  sha?: string
}
export function downloadPath(item: Pick<Selection, 'destination' | 'folder' | 'name'>): string {
  return [item.destination === 'file' ? '' : 'comfyui/models', item.folder, item.name]
    .filter(Boolean)
    .join('/')
}
export type ModelMeta = {
  title: string
  originalName: string
  versionName: string
  base?: string
  words?: string[]
  versionId?: number
  fileId?: number
  page: string
}
export const downloadStages = {
  resolving: '获取下载链接',
  uploading: '发送下载链接',
  waiting: '等待云端执行',
  checking: '检查云盘',
  verifying: '校验已有文件',
  connecting: '连接下载源',
  receiving: '接收文件',
  saving: '保存到云盘',
  cancelling: '正在取消'
}
export type Task = Selection & {
  interrupted?: boolean
  instance?: string
  meta?: ModelMeta
  id: string
  created: number
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
  stage?: keyof typeof downloadStages
  lastProgress?: number
  error?: string
  bytes?: number
  linkedVae?: boolean
  received: number
  rate?: number
  project: string
  result?: string
  title: string
  source: string
}
export type ModelInfo = {
  meta?: ModelMeta
  path: string
  name: string
  sha256: string
  size: number
  source: string
  date: string
}
export type Level = 'info' | 'success' | 'warning' | 'error'
export type Log = {
  time: number
  area: string
  instance?: string
  level: Level
  text: string
}
export type InstanceInfo = RuntimeHardware & {
  id: string
  appId: string
  label?: string
}
export type InstanceState = InstanceInfo & {
  phase: Phase
  hasStats: boolean
  session?: Session
  listed?: boolean
  port?: number
  stats?: Resources
  error?: string
  warning?: string
}
// A server assignment need not have a local CLI name or a supported Studio app.
export type AccountInstance = {
  endpoint: string
  name?: string
  hardware: string
  variant: string
  shape: string
}
export type State = {
  appVersion?: string
  settings: Settings
  instances: Record<string, InstanceState>
  externalInstances: AccountInstance[]
  stoppingExternal?: string
  sessionsTime?: number
  sessionsError?: string
  usage?: Usage
  refreshing: boolean
  accountError?: string
  cpu?: Session
  error?: string
  queue: Task[]
  logs: Log[]
  queueState: string
  queuePaused: boolean
  keyMode: 'none' | 'memory' | 'stored'
  auth?: { canOpen: boolean }
  closing: boolean
  home: string
  modelCount: number
}
export function projectConflict(state: State, appId: string): string | undefined {
  if (!Object.hasOwn(apps, appId)) return
  const app = apps[appId as AppId]
  if (!app.singlePerProject) return
  const existing = Object.values(state.instances).find(
    (row) =>
      row.appId === appId &&
      row.phase !== 'idle' &&
      (!row.session || row.session.folder === state.settings.driveFolder)
  )
  if (existing)
    return `此项目已有 ${app.name} 实例 #${existing.id.slice(-6)}，请使用或先停止该实例。`
  return undefined
}
export function downloadTargets(state: State) {
  return Object.values(state.instances).flatMap(({ appId, label, phase, session }) =>
    phase === 'ready' && session?.mounted && session.folder === state.settings.driveFolder
      ? [{ appId, label, session }]
      : []
  )
}
export function isDownloading(state: State, session?: Session): boolean {
  return (
    !!session &&
    state.queue.some((task) => task.status === 'running' && task.instance === session.name)
  )
}
export type Action =
  | (RuntimeHardware & {
      type: 'start'
      appId: string
      autoOpen: boolean
      label?: string
      version?: string
    })
  | {
      type: 'stop' | 'forceStop' | 'open' | 'reconnect' | 'restart' | 'continueStart' | 'forget'
      instance: string
    }
  | { type: 'stopExternal'; endpoint: string }
  | {
      type:
        | 'refresh'
        | 'clearLogs'
        | 'openFolder'
        | 'authOpen'
        | 'authCancel'
        | 'authReply'
        | 'retryStop'
        | 'resume'
        | 'pause'
        | 'clearCompleted'
    }
  | { type: 'settings'; settings: Settings; key?: string }
  | { type: 'enqueue'; selection: Selection; instance: string }
  | { type: 'assign'; id: string; instance: string }
  | { type: 'cancel' | 'retry' | 'remove'; id: string }
export interface Bridge {
  state: () => Promise<State>
  invoke: (action: Action) => Promise<void>
  comfyVersions: () => Promise<string[]>
  parse: (url: string) => Promise<Catalog>
  watch: (listener: (state: State) => void) => () => void
  platform: string
}
