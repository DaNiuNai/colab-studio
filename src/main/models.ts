import https from 'node:https'
import { HttpsProxyAgent } from 'https-proxy-agent'
import type { Catalog, Selection, Task, ModelFile, Version } from '../shared/types'
import { checkPath } from './storage'

const origins = ['civitai.red', 'civitai.com']
const folderMap: Record<string, string> = {
  checkpoint: 'checkpoints',
  lora: 'loras',
  locon: 'loras',
  lycoris: 'loras',
  dora: 'loras',
  vae: 'vae',
  textualinversion: 'embeddings',
  embedding: 'embeddings',
  controlnet: 'controlnet',
  upscaler: 'upscale_models',
  hypernetwork: 'hypernetworks',
  textencoder: 'text_encoders',
  diffusionmodel: 'diffusion_models'
}
const map = (type: string) => folderMap[String(type).replace(/\s/g, '').toLowerCase()]
function id(s: unknown): number {
  if (!/^[1-9]\d*$/.test(String(s)) || !Number.isSafeInteger(Number(s)))
    throw Error('模型或文件编号无效。')
  return Number(s)
}
export function parseSource(input: string) {
  let url: URL
  try {
    url = new URL(input.trim())
  } catch {
    throw Error('请粘贴完整的 HTTPS 链接。')
  }
  if (url.protocol !== 'https:' || url.username || url.password || /[\s\\]/.test(input.trim()))
    throw Error('请使用不含空格或密码的 HTTPS 链接。')
  for (const key of url.searchParams.keys())
    if (/^(token|api_?key|access_token|signature|x-amz-signature|x-goog-signature)$/i.test(key))
      throw Error('请使用原始模型页或公开链接，密钥请在设置中填写。')
  url.hash = ''
  const host = url.hostname.replace(/^www\./, '')
  if (origins.includes(host)) {
    if (url.port) throw Error('Civitai 链接不应包含自定义端口。')
    const page = url.pathname.match(/^\/models\/(\d+)(?:\/[^/]*)?\/?$/)
    const ver = url.pathname.match(/^\/(?:model-versions|api\/download\/models)\/(\d+)\/?$/)
    if (!page && !ver) throw Error('请粘贴单个 Civitai 模型页、版本页或下载链接。')
    function param(k: string): number | undefined {
      const values = url.searchParams.getAll(k)
      if (values.length > 1) throw Error('版本或文件编号重复。')
      return values.length ? id(values[0]) : undefined
    }
    const specified = param('modelVersionId')
    if (ver && specified && specified !== id(ver[1])) throw Error('版本编号不一致。')
    return {
      kind: 'civitai' as const,
      host,
      url,
      model: page ? id(page[1]) : undefined,
      version: ver ? id(ver[1]) : specified,
      file: param('fileId')
    }
  }
  if (host === 'huggingface.co' || host === 'hf.co') {
    url.pathname = url.pathname.replace(/^(\/[^/]+\/[^/]+)\/blob\//, '$1/resolve/')
    if (!/^\/[^/]+\/[^/]+\/resolve\/[^/]+\/.+/.test(url.pathname))
      throw Error('请选择 Hugging Face 仓库中的具体文件。')
  }
  return { kind: 'direct' as const, host, url }
}
type RawFile = {
  id: number
  name: string
  sizeKB?: number
  hashes?: { SHA256?: string }
  type: string
  metadata?: Record<string, string>
  downloadUrl?: string
}
type RawVersion = {
  trainedWords?: string[]
  id: number
  modelId?: number
  name: string
  baseModel?: string
  files?: RawFile[]
  model?: RawModel
}
type RawModel = { id: number; name: string; type: string; modelVersions?: RawVersion[] }
type Raw = RawVersion & RawModel
type Source = Extract<ReturnType<typeof parseSource>, { kind: 'civitai' }>
export function catalog(page: Source, raw: Raw): Catalog {
  const versionId = page.version
  if (
    (versionId && id(raw.id) !== versionId) ||
    (page.model && id(versionId ? raw.modelId : raw.id) !== page.model)
  )
    throw Error('接口返回的版本与模型不匹配。')
  const model = versionId ? raw.model : raw
  const versions: Version[] = []
  for (const version of versionId ? [raw] : raw.modelVersions || []) {
    const files: ModelFile[] = []
    for (const f of version.files || []) {
      if (
        !/\.(safetensors|sft|gguf|ckpt|bin|pt|pth|onnx)$/i.test(f.name) ||
        (page.file && page.file !== f.id)
      )
        continue
      const attrs = { ...f.metadata, type: f.type } as Record<string, string>
      if (
        !page.file &&
        page.url.pathname.startsWith('/api/download/') &&
        ['type', 'format', 'size', 'fp'].some(
          (k) =>
            page.url.searchParams.has(k) &&
            page.url.searchParams.get(k)?.toLowerCase() !== String(attrs[k]).toLowerCase()
        )
      )
        continue
      const sha = f.hashes?.SHA256?.toLowerCase()
      if (sha && !/^[a-f0-9]{64}$/.test(sha)) throw Error('文件校验值格式不正确。')
      const folder = map(f.type) || map(model?.type || '') || ''
      files.push({
        fileId: id(f.id),
        name: f.name,
        folder,
        sha,
        bytes: f.sizeKB ? Math.round(f.sizeKB * 1024) : undefined,
        precision: [f.type, attrs.format, attrs.fp, attrs.size].filter(Boolean).join(' · '),
        linkedVae: f.type === 'VAE' && /[?&]type=VAE(?:&|$)/i.test(f.downloadUrl || '')
      })
    }
    if (files.length)
      versions.push({
        id: id(version.id),
        name: version.name || String(version.id),
        base: version.baseModel,
        words: version.trainedWords,
        files
      })
  }
  if (!versions.length) throw Error('没有可下载的权重，请检查版本和账号权限。')
  return { source: page.host, title: model?.name || 'Civitai', versions }
}

class NetworkFailure extends Error {}
function request(
  host: string,
  path: string,
  key: string,
  download: boolean,
  proxy: string,
  signal?: AbortSignal
): Promise<Raw | string> {
  if (!origins.includes(host)) throw Error('未知 API 站点。')
  return new Promise((resolve, reject) => {
    const req = https.get(
      {
        hostname: host,
        path,
        signal,
        agent: proxy ? new HttpsProxyAgent(proxy) : false,
        headers: {
          'User-Agent': 'Colab-Studio/0.1',
          Accept: download ? '*/*' : 'application/json',
          ...(key ? { Authorization: 'Bearer ' + key } : {})
        }
      },
      (res) => {
        const status = res.statusCode || 0
        if (download && [301, 302, 303, 307, 308].includes(status)) {
          const link = res.headers.location || ''
          res.destroy()
          try {
            const target = new URL(link)
            if (
              target.protocol !== 'https:' ||
              origins.includes(target.hostname.replace(/^www\./, '')) ||
              target.username ||
              target.password ||
              (key && decodeURIComponent(link).includes(key))
            )
              throw Error()
            resolve(link)
          } catch {
            reject(Error('获取临时链接失败，请检查 API Key 与访问权限。'))
          }
          return
        }
        if (status !== 200 || download) {
          res.destroy()
          reject(
            Error(
              [401, 403].includes(status)
                ? 'Civitai 拒绝访问，请在设置中检查 API Key 和账号权限。'
                : status === 429
                  ? 'Civitai 请求过于频繁，请稍后重试。'
                  : `Civitai 请求失败 (HTTP ${status})，请检查链接。`
            )
          )
          return
        }
        const chunks: Buffer[] = []
        let size = 0
        res.on('data', (chunk) => {
          size += chunk.length
          if (size > 32 * 1024 * 1024) {
            reject(Error('模型信息过大，请指定版本。'))
            res.destroy()
          } else chunks.push(chunk)
        })
        res.on('error', () => reject(new NetworkFailure()))
        res.on('end', () => {
          try {
            resolve(JSON.parse(Buffer.concat(chunks).toString()))
          } catch {
            reject(Error('模型接口未返回有效数据。'))
          }
        })
      }
    )
    const timer = setTimeout(() => req.destroy(Error('timeout')), proxy ? 25000 : 8500)
    req.on('close', () => clearTimeout(timer))
    req.on('error', () => reject(new NetworkFailure()))
  })
}

export class Models {
  private proxyUntil = 0
  constructor(
    private getKey: () => Promise<string>,
    private getProxy: () => string
  ) {}
  private async api(host: string, path: string, download = false, signal?: AbortSignal) {
    const key = await this.getKey(),
      proxy = this.getProxy()
    const attempts =
      proxy && Date.now() < this.proxyUntil ? [proxy, ''] : proxy ? ['', proxy] : ['']
    for (const via of attempts) {
      signal?.throwIfAborted()
      try {
        const data = await request(host, path, key, download, via, signal)
        this.proxyUntil = via ? Date.now() + 120000 : 0
        return data
      } catch (e) {
        if (!(e instanceof NetworkFailure)) throw e
      }
    }
    throw Error('无法连接 Civitai，请检查网络和代理设置。')
  }
  async parse(url: string): Promise<Catalog> {
    const page = parseSource(url)
    if (page.kind === 'direct') {
      let name = decodeURIComponent(page.url.pathname.split('/').pop() || '')
      if (!name.includes('.')) name = ''
      const paths = page.url.pathname.split('/')
      const folder = paths.includes('split_files') ? paths[paths.indexOf('split_files') + 1] : ''
      return {
        source: page.host,
        title: name || '直链文件',
        versions: [{ name: '原始文件', files: [{ name, folder }] }]
      }
    }
    const data = await this.api(
      page.host,
      page.version ? '/api/v1/model-versions/' + page.version : '/api/v1/models/' + page.model
    )
    return catalog(page, data as Raw)
  }
  async prepare(
    input: Selection
  ): Promise<Omit<Task, 'id' | 'created' | 'status' | 'received' | 'project'>> {
    checkPath(input.folder, input.name, input.destination)
    const page = parseSource(input.url)
    const info = await this.parse(input.url)
    const v = info.versions.find((x) => x.id === input.version),
      file = v?.files.find((x) => x.fileId === input.file)
    if (!v || !file) throw Error('所选版本或文件已经变化，请重新解析。')
    if (input.sha && file.sha && input.sha.toLowerCase() !== file.sha)
      throw Error('校验值与发布者提供的 SHA-256 不匹配。')
    return {
      ...input,
      meta: {
        title: info.title,
        originalName: file.name,
        versionName: v.name,
        base: v.base,
        versionId: v.id,
        fileId: file.fileId,
        words: v.words,
        page: page.url.origin + page.url.pathname
      },
      url: page.url.href,
      sha: file.sha || input.sha?.toLowerCase(),
      bytes: file.bytes,
      linkedVae: file.linkedVae,
      title: info.title,
      source: page.host
    }
  }
  async resolve(item: Task, signal?: AbortSignal): Promise<string> {
    const page = parseSource(item.url)
    if (page.kind === 'direct') return page.url.href
    const query = item.linkedVae ? 'type=VAE' : 'fileId=' + id(item.file)
    return (await this.api(
      page.host,
      `/api/download/models/${id(item.version)}?${query}`,
      true,
      signal
    )) as string
  }
}
