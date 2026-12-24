export const hardware = ['CPU', 'T4', 'L4', 'A100', 'G4'] as const
export type GPU = (typeof hardware)[number]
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
  port: 8188,
  driveFolder: 'Comfy-Colab',
  version: 'v0.49.0',
  customNodes: false,
  manager: true,
  restoreDeps: true,
  disablePartnerNodes: true,
  reuse: true,
  proxy: 'http://127.0.0.1:10808',
  defaultFolder: 'checkpoints'
}
export type Settings = typeof defaults
export type Phase =
  | 'idle'
  | 'checking'
  | 'creating'
  | 'mounting'
  | 'installing'
  | 'starting'
  | 'restarting'
  | 'connecting'
  | 'ready'
  | 'stopping'
  | 'recovery'
export type Usage = { balance: number; rate: number; active: number; time: number }
export type Session = {
  name: string
  gpu: GPU
  since: number
  folder: string
  mounted: boolean
  version?: string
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
  url: string
  version?: number
  file?: number
  folder: string
  name: string
  sha?: string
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
export type Task = Selection & {
  meta?: ModelMeta
  id: string
  created: number
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'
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
  area: '系统' | '实例' | '下载' | 'ComfyUI'
  level: Level
  text: string
}
export type State = {
  settings: Settings
  phase: Phase
  usage?: Usage
  refreshing: boolean
  accountError?: string
  canvas?: Session
  cpu?: Session
  port?: number
  stats?: Resources
  error?: string
  nodeWarning?: string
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
export type Action =
  | { type: 'start'; gpu: GPU; autoOpen: boolean }
  | {
      type:
        | 'stop'
        | 'open'
        | 'refresh'
        | 'reconnect'
        | 'restart'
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
  | { type: 'enqueue'; selection: Selection }
  | { type: 'cancel' | 'retry' | 'remove'; id: string }
export interface Bridge {
  state: () => Promise<State>
  invoke: (action: Action) => Promise<void>
  parse: (url: string) => Promise<Catalog>
  watch: (listener: (state: State) => void) => () => void
  platform: string
}
