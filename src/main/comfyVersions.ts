import { z } from 'zod'
import { comfyVersionTag } from '../shared/apps'

const releases = 'https://api.github.com/repos/Comfy-Org/ComfyUI/releases'
const stableRelease = z.object({
  tag_name: z.string().regex(comfyVersionTag),
  draft: z.literal(false),
  prerelease: z.literal(false)
})

async function request(suffix: string, signal?: AbortSignal): Promise<unknown> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const timeout = AbortSignal.timeout(10000)
    try {
      const response = await fetch(releases + suffix, {
        headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Colab-Studio' },
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout
      })
      if (!response.ok) break
      return await response.json()
    } catch (error) {
      signal?.throwIfAborted()
      if (error instanceof SyntaxError) break
    }
  }
  throw Error('无法从 GitHub 获取 ComfyUI 版本，请稍后重试或指定版本号。')
}

// Cache the picker list only. Always resolve GitHub's latest release at launch.
let cache: { versions: string[]; until: number } | undefined
let pending: Promise<string[]> | undefined

export async function listComfyVersions(): Promise<string[]> {
  if (cache && Date.now() < cache.until) return cache.versions
  pending ??= request('?per_page=100')
    .then((data) => {
      const tags = new Set<string>()
      if (Array.isArray(data)) {
        for (const item of data) {
          const release = stableRelease.safeParse(item)
          if (release.success) tags.add(release.data.tag_name)
        }
      }
      const versions = [...tags]
      if (!versions.length) throw Error('未找到 ComfyUI 正式版。')
      cache = { versions, until: Date.now() + 5 * 60_000 }
      return versions
    })
    .finally(() => {
      pending = undefined
    })
  return pending
}

export async function latestComfyVersion(signal: AbortSignal): Promise<string> {
  const release = stableRelease.safeParse(await request('/latest', signal))
  if (!release.success) throw Error('无法确认 ComfyUI 最新正式版，请指定版本号。')
  return release.data.tag_name
}
