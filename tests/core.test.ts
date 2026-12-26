import test from 'node:test'
import assert from 'node:assert/strict'
import { ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { PassThrough } from 'node:stream'
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { catalog, parseSource, Models } from '../src/main/models'
import { Store, checkPath } from '../src/main/storage'
import { Cli, parseSessions, parseUsage, scrub } from '../src/main/cli'
import { applications, type Application } from '../src/main/apps'
import { listComfyVersions } from '../src/main/comfyVersions'
import { Studio } from '../src/main/studio'
import { Tunnel } from '../src/main/tunnel'
import { defaults, type Action, type Selection } from '../src/shared/types'

const sha = 'a'.repeat(64)
const sample: Selection = {
  url: 'https://example.org/weights.safetensors',
  folder: 'loras/风格',
  name: '测试.safetensors',
  sha
}
const usage = 'Current balance: 1,234.56 compute units\nUsage rate: 2.63/hr\nActive assignments: 1'
const remote = {
  id: 4,
  modelId: 17,
  name: 'v4',
  model: { id: 17, name: 'Test', type: 'LORA' },
  type: 'LORA',
  files: [
    {
      id: 1,
      name: 'first.safetensors',
      type: 'Model',
      hashes: { SHA256: sha },
      metadata: { fp: 'fp16' }
    },
    { id: 2, name: 'other.safetensors', type: 'VAE' },
    { id: 3, name: 'dataset.zip', type: 'Training Data' }
  ]
}
test('Civitai versions, files, type and SHA on both origins', () => {
  for (const host of ['civitai.com', 'www.civitai.red']) {
    const page = parseSource('https://' + host + '/models/17/abc?modelVersionId=4')
    assert.equal(page.kind, 'civitai')
    const info = catalog(page, remote)
    assert.deepEqual(
      info.versions[0].files.map((f) => f.folder),
      ['loras', 'vae']
    )
    assert.equal(info.versions[0].files[0].sha, sha)
    assert.throws(() => catalog(page, { ...remote, modelId: 3 }))
    const model = parseSource('https://' + host + '/models/17')
    assert.equal(model.kind, 'civitai')
    assert.equal(
      catalog(model, { ...remote, id: 17, modelVersions: [remote, { ...remote, id: 6 }] }).versions
        .length,
      2
    )
    const file = parseSource('https://' + host + '/api/download/models/4?fileId=2')
    assert.equal(file.kind, 'civitai')
    assert.equal(catalog(file, remote).versions[0].files[0].fileId, 2)
  }
})
test('Reject credentials and path traversal; do not send a key to lookalike sites', async () => {
  for (const url of [
    'http://x.com',
    'https://user@x.com',
    'https://civitai.red/models/22?token=abc',
    'https://hf.co/foo/bar',
    'https://civitai.com:123/models/1'
  ])
    assert.throws(() => parseSource(url))
  for (const dir of ['../x', 'models/vae', '/ckpt', 'vae//foo', 'a\\b'])
    assert.throws(() => checkPath(dir, 'x.pt'))
  assert.throws(() => checkPath('vae', '../x'))
  const model = new Models(
    async () => {
      throw Error('leak')
    },
    () => ''
  )
  assert.equal(
    (await model.parse('https://civitai.red.example.net/abc.bin')).source,
    'civitai.red.example.net'
  )
  const url = 'https://huggingface.co/user/model/blob/main/split_files/loras/Weight%20A.safetensors'
  assert.match(parseSource(url).url.href, /\/resolve\//)
  const item = (await model.parse(url)).versions[0].files[0]
  assert.equal(item.name, 'Weight A.safetensors')
  assert.equal(item.folder, 'loras')
  assert(!scrub('https://domain/path?token=secret Bearer secret').includes('secret'))
})
test('Usage, account errors and rates', () => {
  assert.equal(parseUsage(usage).balance, 1234.56)
  assert.equal(parseUsage(usage).active, 1)
  assert.equal(parseUsage(usage).rate, 2.63)
  assert.throws(() => parseUsage('Enter the authorization code:'))
})
const noSessions = '[colab] No active sessions found on server.'
const remoteRows = [
  '[分析笔记本] gpu-one | Hardware: H100 | Shape: High-RAM | Variant: GPU',
  '[?] tpu-two | Hardware: V6E1 | Shape: Standard | Variant: TPU',
  '[?] cpu-three | Hardware: CPU | Shape: Standard | Variant: DEFAULT'
]

test('parse account assignments by endpoint, including multiple anonymous sessions', () => {
  const rows = parseSessions(
    ['[colab] Update available', ...remoteRows, remoteRows[0]].join('\r\n')
  )
  assert.equal(rows.length, 3)
  assert.deepEqual(rows[0], {
    name: '分析笔记本',
    endpoint: 'gpu-one',
    hardware: 'H100',
    shape: 'High-RAM',
    variant: 'GPU'
  })
  assert.equal(rows[1].name, undefined)
  assert.equal(rows[2].hardware, 'CPU')
  assert.deepEqual(parseSessions(noSessions), [])
  for (const data of [
    '',
    'unknown',
    remoteRows[0].replace('gpu-one', '--all'),
    remoteRows.join('\n') + '\n[?] invalid | Hardware: T4'
  ])
    assert.throws(() => parseSessions(data), /实例列表/)
})
async function until(ok: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (ok()) return
    await delay(5)
  }
  assert.fail('Operation timed out')
}
function latest(studio: Studio, appId = 'comfyui') {
  return Object.values(studio.state.instances)
    .filter((row) => row.appId === appId)
    .at(-1)!
}
function app(
  t: import('node:test').TestContext,
  definitions: Record<string, Application> = applications,
  seed?: (store: Store) => void
) {
  const dir = resolve('.smoke/test')
  mkdirSync(dir, { recursive: true })
  const root = mkdtempSync(join(dir, 'case-'))
  const store = new Store(root)
  seed?.(store)
  const vault = { mode: 'none' as const, read: async () => '', set: async () => {} }
  const studio = new Studio(
    store,
    vault,
    resolve('cloud'),
    {
      open: () => {},
      notify: () => {},
      folder: () => {}
    },
    definitions
  )
  t.after(() => {
    studio.flush()
    rmSync(root, { recursive: true, force: true })
  })
  const calls: string[][] = []
  const tasks: string[] = []
  const launches: Record<string, unknown>[] = []
  studio.cli.run = async (args, opts) => {
    calls.push(args)
    if (args[0] === 'usage') return usage
    if (args[0] === 'sessions') {
      const sessions = Object.values(studio.state.instances).flatMap(({ session }) =>
        session
          ? [
              `[${session.name}] vm-${session.name} | Hardware: ${session.gpu} | Shape: Standard | Variant: GPU`
            ]
          : []
      )
      return sessions.join('\n') || '[colab] No active sessions found on server.'
    }
    if (args[0] === 'exec' && opts?.input) {
      const text = opts.input
      const data = JSON.parse(
        JSON.parse(text.split('\n')[1].slice('studio_options=json.loads('.length, -1))
      )
      if (text.includes('STUDIO_INDEXED')) return 'STUDIO_INDEXED'
      if (text.includes('STUDIO_READY')) {
        assert(text.includes('def stop_server('))
        assert(!text.includes('flush_and_unmount'))
        if (text.includes('def start_toolkit(')) opts.onLine?.('STUDIO_OUTPUT ai-toolkit/output')
        launches.push(data)
        opts.onLine?.('STUDIO_STARTING')
        return 'STUDIO_READY'
      }
      if (text.includes('STUDIO_RESULT')) {
        tasks.push(data.name)
        await delay(30)
        opts.onLine?.('STUDIO_PROGRESS 10 100')
        return (
          'STUDIO_RESULT ' +
          JSON.stringify({
            size: 100,
            sha256: sha,
            source: 'test',
            date: 'now',
            name: data.name,
            path: [data.folder, data.name].filter(Boolean).join('/')
          })
        )
      }
    }
    return ''
  }
  const mockTunnels = () => {
    for (const runtime of Object.values(studio.runtimes)) {
      runtime.tunnel.connect = async (_, preferred) => preferred
      runtime.poll = async () => {}
    }
  }
  mockTunnels()
  const action = (a: Action) => {
    const result = studio.action(a)
    if (a.type === 'start') mockTunnels()
    return result
  }
  const enqueue = (name: string, instance = latest(studio)?.session?.name || '') =>
    action({ type: 'enqueue', instance, selection: { ...sample, name } })
  return { studio, store, calls, tasks, launches, action, enqueue }
}
const stable = (tag_name: string) => ({ tag_name, draft: false, prerelease: false })

test('account refresh deduplicates local VMs, never adopts external sessions and stops only a listed endpoint', async (t) => {
  const { studio, action, calls, store, enqueue } = app(t)
  let rows = [...remoteRows]
  const run = studio.cli.run
  studio.cli.run = async (args, opts) => {
    const output = await run(args, opts)
    if (args[0] === 'sessions') return [output === noSessions ? '' : output, ...rows].join('\n')
    if (args[0] === 'stop') rows = rows.filter((row) => !row.includes('] ' + args[2] + ' |'))
    return output
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
  const row = latest(studio)
  await until(() => row.phase === 'ready' && !studio.state.refreshing)
  assert.equal(row.session?.endpoint, 'vm-' + row.id)
  assert.equal(studio.state.externalInstances.length, 3)
  assert.equal(store.sessions(applications).owned.length, 1)
  assert.equal(calls.filter(([cmd]) => cmd === 'sessions').length, 1)
  await assert.rejects(enqueue('x.pt', 'tpu-two'), /就绪/)
  await assert.rejects(action({ type: 'restart', instance: 'gpu-one' }), /不存在/)
  for (const endpoint of [row.id, 'vm-' + row.id, '分析笔记本', '--all', 'unlisted'])
    await assert.rejects(action({ type: 'stopExternal', endpoint }), /重新确认/)
  const before = calls.length
  await action({ type: 'stopExternal', endpoint: 'tpu-two' })
  await until(() => !studio.state.refreshing)
  assert.deepEqual(
    calls.slice(before).filter(([cmd]) => !['sessions', 'usage'].includes(cmd)),
    [['stop', '-s', 'tpu-two']]
  )
  assert.equal(calls.filter(([cmd]) => cmd === 'sessions').length, 2)
  assert.equal(studio.state.externalInstances.length, 2)
  assert.equal(row.phase, 'ready')
  await studio.shutdown()
  assert.deepEqual(
    calls.filter(([cmd]) => cmd === 'stop').map((args) => args[2]),
    ['tpu-two', row.id]
  )
})

test('refresh failures keep last accounts and prevent stale stops, manual clicks coalesce', async (t) => {
  const { studio, action, calls } = app(t)
  const sessions = t.mock.method(studio.cli, 'sessions', async () =>
    parseSessions(remoteRows.join('\n'))
  )
  await Promise.all([action({ type: 'refresh' }), action({ type: 'refresh' })])
  assert.equal(sessions.mock.callCount(), 1)
  assert.equal(studio.busy, false)
  sessions.mock.mockImplementationOnce(async () => {
    throw Error('offline')
  })
  await action({ type: 'refresh' })
  assert.match(studio.state.sessionsError!, /offline/)
  assert.equal(studio.state.externalInstances.length, 3)
  assert.equal(studio.state.accountError, undefined)
  await assert.rejects(action({ type: 'stopExternal', endpoint: 'gpu-one' }), /刷新/)
  await action({ type: 'refresh' })
  assert.equal(studio.state.sessionsError, undefined)
  assert(await studio.shutdown())
  assert(!calls.some(([cmd]) => cmd === 'stop'))
})

test('session checkpoints are on disk before the corresponding VM commands', async (t) => {
  const { studio, store, action } = app(t)
  const run = studio.cli.run
  const stages: (string | undefined)[] = []
  const readStage = () => store.sessions(applications).owned[0]?.session.stage
  studio.cli.run = async (args, opts) => {
    const launching = opts?.input?.includes('STUDIO_READY')
    if (launching || ['new', 'drivemount', 'status', 'stop'].includes(args[0]))
      stages.push(readStage())
    const result = await run(args, opts)
    if (launching) stages.push(readStage())
    return result
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'T4', autoOpen: false })
  const current = latest(studio)
  await until(() => current.phase === 'ready' && !studio.state.refreshing)
  assert.equal(readStage(), 'ready')
  const poll = t.mock.method(studio.runtimes[current.id], 'poll', async () => {})
  await action({ type: 'refresh' })
  assert.equal(poll.mock.callCount(), 1)
  await action({ type: 'restart', instance: current.id })
  await until(() => current.phase === 'ready')
  await action({ type: 'stop', instance: current.id })
  assert.equal(readStage(), undefined)
  assert.deepEqual(stages, [
    'creating',
    'mounting',
    'installing',
    'starting',
    'connecting',
    'restarting',
    'starting',
    'connecting',
    'stopping'
  ])
})

test('reopening after interruption records the last stage and never resumes or releases without a click', async (t) => {
  for (const stage of [
    'creating',
    'mounting',
    'installing',
    'starting',
    'connecting',
    'ready',
    'restarting',
    'stopping'
  ]) {
    const mounted = !['creating', 'mounting'].includes(stage)
    const session = {
      name: 'comfy-0123456789abcdef',
      gpu: 'T4',
      mounted,
      stage,
      folder: 'Demo',
      since: 123,
      version: 'v0.49.0'
    }
    const { studio, action, calls, store, launches } = app(t, applications, (storage) => {
      storage.write('sessions.json', { instances: [{ appId: 'comfyui', session }] })
      storage.write('downloads.json', [
        { ...sample, status: 'running', id: 'incomplete', instance: session.name }
      ])
    })
    await action({ type: 'refresh' })
    const row = latest(studio)
    assert.equal(row.phase, 'recovery')
    assert.equal(row.listed, true)
    assert.equal(row.session?.stage, stage)
    assert.equal(studio.state.queuePaused, true)
    assert.equal(studio.state.queue[0].interrupted, true)
    assert.equal(studio.state.queue[0].status, 'failed')
    assert.deepEqual(calls.map(([cmd]) => cmd).sort(), ['sessions', 'usage'])
    if (stage === 'stopping') {
      await action({ type: 'stop', instance: row.id })
      assert.equal(calls.filter(([cmd]) => cmd === 'stop').length, 1)
      continue
    }
    const incomplete = !mounted || stage === 'installing'
    await action({ type: incomplete ? 'continueStart' : 'reconnect', instance: row.id })
    await until(() => row.phase === 'ready')
    assert.equal(store.sessions(applications).owned[0].session.stage, 'ready')
    assert.equal(launches.length, incomplete ? 1 : 0)
    assert.equal(calls.filter(([cmd]) => cmd === 'drivemount').length, mounted ? 0 : 1)
    assert(!calls.some(([cmd]) => cmd === 'new' || cmd === 'stop' || cmd === 'upload'))
    assert.equal(calls.filter(([cmd]) => cmd === 'sessions').length, 1)
    await studio.shutdown()
  }
})

test('an unlisted or replaced session is kept for review, never stopped on exit', async (t) => {
  const session = {
    name: 'comfy-0123456789abcdef',
    gpu: 'T4',
    mounted: true,
    folder: 'Demo',
    since: 123,
    endpoint: 'old'
  }
  const { studio, action, calls, store } = app(t, applications, (storage) =>
    storage.write('sessions.json', { canvas: session })
  )
  await action({ type: 'refresh' })
  assert.equal(latest(studio).listed, false)
  assert.equal(studio.state.externalInstances[0].endpoint, 'vm-' + session.name)
  await assert.rejects(action({ type: 'reconnect', instance: session.name }), /未找到/)
  await assert.rejects(action({ type: 'stop', instance: session.name }), /未找到/)
  assert(await studio.shutdown())
  assert(!calls.some(([cmd]) => cmd === 'stop' || cmd === 'exec'))
  assert.equal(store.sessions(applications).owned[0].session.endpoint, 'old')
  const restored = app(t, applications, (storage) =>
    storage.write('sessions.json', { canvas: session })
  )
  restored.studio.cli.sessions = async () => []
  await restored.action({ type: 'refresh' })
  await restored.action({ type: 'forget', instance: session.name })
  assert.equal(restored.store.sessions(applications).owned.length, 0)
  assert(!restored.calls.some(([cmd]) => cmd === 'stop'))
})

test('Drive defaults respect saved project names and reject repeated project roots in model paths', (t) => {
  const { store } = app(t)
  assert.equal(store.settings().driveFolder, 'ColabStudio')
  for (const folder of [defaults.driveFolder, 'Comfy-Colab'])
    assert.throws(() => checkPath(folder.toUpperCase() + '/models/loras', 'example.pt'))
  for (const driveFolder of ['Comfy-Colab', '我的项目']) {
    store.write('settings.json', { driveFolder })
    assert.equal(store.settings().driveFolder, driveFolder)
  }
})

test('AI Toolkit is single per project from allocation to release, independent of ComfyUI', async (t) => {
  const { studio, store, action, calls, launches, enqueue } = app(t, applications, (s) => {
    s.write('settings.json', { apps: { comfyui: { port: 9123 } } })
  })
  const settings = studio.state.settings
  assert.equal(settings.apps.comfyui.port, 9123)
  assert.equal(settings.apps.aitoolkit.port, 8675)
  const update = (port: number) =>
    action({
      type: 'settings',
      settings: { ...settings, apps: { ...settings.apps, aitoolkit: { port } } }
    })
  await assert.rejects(update(0), /端口/)
  await update(9124)
  assert.equal(store.settings().apps.aitoolkit.port, 9124)
  const start = { type: 'start', appId: 'aitoolkit', gpu: 'L4', autoOpen: false } as const
  await assert.rejects(action({ ...start, version: 'latest' }), /版本/)
  await action({ ...start, appId: 'comfyui' })
  await action(start)
  const toolkit = latest(studio, start.appId)
  assert.equal(toolkit.phase, 'waiting')
  await assert.rejects(action(start), /已有 AI Toolkit/)
  await action({ ...start, appId: 'comfyui' })
  await until(() => Object.values(studio.state.instances).every((row) => row.phase === 'ready'))
  assert.match(toolkit.id, /^aitk-[0-9a-f]{16}$/)
  assert.equal(toolkit.port, 9124)
  assert.equal(toolkit.session?.version, 'v0.14.8')
  assert.equal(toolkit.session?.output, 'ai-toolkit/output')
  assert.deepEqual(
    launches.find((opt) => opt.instance === toolkit.id),
    {
      project: defaults.driveFolder,
      gpu: 'L4',
      instance: toolkit.id,
      restart: false
    }
  )
  await assert.rejects(action(start), /已有 AI Toolkit/)
  await enqueue('training.pt', toolkit.id)
  await until(() => studio.state.queue[0].status === 'done')
  assert.equal(studio.state.queue[0].instance, toolkit.id)
  await action({ type: 'restart', instance: toolkit.id })
  await until(() => toolkit.phase === 'ready')
  assert.equal(launches.at(-1)?.restart, true)
  assert.equal(launches.at(-1)?.instance, toolkit.id)
  assert.equal(calls.filter(([command]) => command === 'new').length, 3)
  const snapshot = store.read('sessions.json', {})
  await action({ type: 'stop', instance: toolkit.id })
  assert.equal(Object.keys(studio.state.instances).length, 2)
  await action(start)
  await until(() => latest(studio, start.appId).phase === 'ready')
  await studio.shutdown()

  const restored = app(t, applications, (s) => s.write('sessions.json', snapshot))
  const saved = latest(restored.studio, start.appId)
  assert.equal(saved.session?.output, 'ai-toolkit/output')
  await assert.rejects(restored.action(start), /已有 AI Toolkit/)
  await restored.action({ type: 'reconnect', instance: saved.id })
  await until(() => saved.phase === 'ready')
  assert.equal(restored.launches.length, 0)
  await restored.studio.shutdown()
})

test('a reported AI Toolkit backup failure keeps the VM available for a retry', async (t) => {
  const { studio, action, calls } = app(t)
  const start = { type: 'start', appId: 'aitoolkit', gpu: 'A100', autoOpen: false } as const
  await action(start)
  const row = latest(studio, start.appId)
  await until(() => row.phase === 'ready')
  const run = studio.cli.run
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('flush_and_unmount')) {
      opts.onLine?.('STUDIO_SYNC_FAILED')
      throw Error('mock backup failed')
    }
    return run(args, opts)
  }
  await action({ type: 'stop', instance: row.id })
  assert.equal(row.phase, 'recovery')
  assert.match(row.error!, /任务记录同步失败/)
  assert(!calls.some(([command]) => command === 'stop'))
  await assert.rejects(action(start), /已有 AI Toolkit/)
  studio.cli.run = run
  assert(await studio.shutdown())
})

test('AI Toolkit checks its queue and reports device stats in bytes', async (t) => {
  const toolkit = applications.aitoolkit
  let queues: unknown = []
  t.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(options.redirect, 'error')
    assert(url.startsWith('http://127.0.0.1:8675/api/'))
    if (url.endsWith('/queue')) return Response.json({ queues })
    if (url.endsWith('/cpu')) return Response.json({ totalMemory: 51200, availableMemory: 44000 })
    if (url.endsWith('/gpu'))
      return Response.json({ gpus: [{ name: 'L4', memory: { total: 23034, free: 22000 } }] })
    throw Error('Unexpected API')
  })
  await toolkit.probe(toolkit.remotePort)
  queues = null
  await assert.rejects(toolkit.probe(8675), /任务队列/)
  const mib = 1024 ** 2
  assert.deepEqual(await toolkit.stats(8675), {
    gpu: 'L4',
    free: 22000 * mib,
    total: 23034 * mib,
    ram: 51200 * mib,
    ramFree: 44000 * mib
  })
})

test('ComfyUI picker retries failures, shares requests and lists only unique stable tags', async (t) => {
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://api.github.com/repos/Comfy-Org/ComfyUI/releases?per_page=100')
    if (++calls === 1) return new Response(null, { status: 403 })
    return Response.json([
      null,
      stable('nightly'),
      stable('../unsafe'),
      { ...stable('v1.1.0'), draft: true },
      { ...stable('v1.0.1'), prerelease: true },
      stable('v1.0.0'),
      stable('v1.0.0'),
      stable('v0.49.0')
    ])
  })
  await assert.rejects(listComfyVersions(), /GitHub/)
  const expected = ['v1.0.0', 'v0.49.0']
  assert.deepEqual(await Promise.all([listComfyVersions(), listComfyVersions()]), [
    expected,
    expected
  ])
  assert.deepEqual(await listComfyVersions(), expected)
  assert.equal(calls, 2)
})

test('latest is resolved per allocation, overrides are local and restored sessions stay pinned', async (t) => {
  const { studio, store, action, launches } = app(t)
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    assert.equal(url, 'https://api.github.com/repos/Comfy-Org/ComfyUI/releases/latest')
    return Response.json(stable('v1.0.' + ++calls))
  })
  const settings = studio.state.settings
  await action({
    type: 'settings',
    settings: {
      ...settings,
      apps: { ...settings.apps, comfyui: { ...settings.apps.comfyui, version: 'latest' } }
    }
  })
  const start = { type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false } as const
  for (const version of [undefined, 'v0.48.0', 'latest']) {
    await action({ ...start, version })
    const row = latest(studio)
    await until(() => row.phase === 'ready' || !!row.error)
    assert.equal(row.error, undefined, JSON.stringify(studio.state.logs))
  }
  assert.equal(store.settings().apps.comfyui.version, 'latest')
  assert.equal(studio.state.settings.apps.comfyui.version, 'latest')
  const expected = ['v1.0.1', 'v0.48.0', 'v1.0.2']
  assert.deepEqual(
    launches.map((launch) => launch.version),
    expected
  )
  assert.deepEqual(
    store.sessions(applications).owned.map(({ session }) => session.version),
    expected
  )
  const snapshot = store.read('sessions.json', {})
  await studio.shutdown()
  const restored = app(t, applications, (s) => s.write('sessions.json', snapshot))
  const row = latest(restored.studio)
  await restored.action({ type: 'restart', instance: row.id })
  await until(() => row.phase === 'ready')
  assert.equal(restored.launches[0].version, 'v1.0.2')
  assert.equal(calls, 2)
  await restored.studio.shutdown()
})

test('invalid or unavailable ComfyUI versions never allocate a VM', async (t) => {
  const { studio, action, calls } = app(t)
  const start = { type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false } as const
  for (const version of ['', 'main', '../v1.0.0', 'v1.0', 'v1.0.0-rc1'])
    await assert.rejects(action({ ...start, version }), /版本/)
  assert.deepEqual(studio.state.instances, {})
  let response: Response
  t.mock.method(globalThis, 'fetch', async () => response)
  for (response of [
    new Response(null, { status: 429 }),
    Response.json({ ...stable('v1.0.0'), prerelease: true }),
    Response.json(stable('../bad'))
  ]) {
    await action({ ...start, version: 'latest' })
    const row = latest(studio)
    await until(() => row.phase === 'idle')
    assert.match(row.error!, /版本/)
    assert.equal(row.session, undefined)
    await action({ type: 'stop', instance: row.id })
  }
  assert.equal(calls.length, 0)
})

test('latest retries a transient failure and respects cancellation before allocation', async (t) => {
  const { studio, action, calls } = app(t)
  const start = {
    type: 'start',
    appId: 'comfyui',
    gpu: 'CPU',
    version: 'latest',
    autoOpen: false
  } as const
  let requests = 0
  t.mock.method(globalThis, 'fetch', async (_url: string, { signal }: { signal: AbortSignal }) => {
    requests++
    if (requests === 1) throw Error('network')
    if (requests === 2) return Response.json(stable('v1.2.3'))
    return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason)))
  })
  await action(start)
  const first = latest(studio)
  await until(() => first.phase === 'ready')
  assert.equal(first.session?.version, 'v1.2.3')
  await action(start)
  const pending = latest(studio)
  await action({ type: 'stop', instance: pending.id })
  assert.equal(requests, 3)
  assert.equal(studio.state.instances[pending.id], undefined)
  assert.equal(calls.filter(([cmd]) => cmd === 'new').length, 1)
  await studio.shutdown()
})

test('high memory is requested per allocation and survives session recovery', async (t) => {
  const { studio, store, calls, action } = app(t)
  const start = { type: 'start', appId: 'comfyui', autoOpen: false } as const
  await Promise.all([
    action({ ...start, gpu: 'CPU', highMem: true }),
    action({ ...start, gpu: 'T4', highMem: true }),
    action({ ...start, gpu: 'T4' }),
    action({ ...start, gpu: 'A100', highMem: true }),
    action({ ...start, gpu: 'CPU', highMem: false })
  ])
  const rows = Object.values(studio.state.instances)
  await until(() => rows.every((row) => row.phase === 'ready'))
  assert.deepEqual(
    calls.filter(([cmd]) => cmd === 'new'),
    [
      ['new', '-s', rows[0].id, '--high-mem'],
      ['new', '-s', rows[1].id, '--gpu', 'T4', '--high-mem'],
      ['new', '-s', rows[2].id, '--gpu', 'T4'],
      ['new', '-s', rows[3].id, '--gpu', 'A100', '--high-mem'],
      ['new', '-s', rows[4].id]
    ]
  )
  assert.equal(calls.filter((args) => args.includes('--high-mem')).length, 3)
  const snapshot = store.read('sessions.json', {})
  assert(await studio.shutdown())

  const restored = app(t, applications, (s) => s.write('sessions.json', snapshot))
  const recovered = Object.values(restored.studio.state.instances)
  assert.deepEqual(
    recovered.map((row) => row.highMem),
    [true, true, false, true, false]
  )
  const [cpu] = recovered
  await restored.action({ type: 'reconnect', instance: cpu.id })
  await until(() => cpu.phase === 'ready')
  await restored.action({ type: 'restart', instance: cpu.id })
  await until(() => cpu.phase === 'ready')
  assert.equal(cpu.session?.highMem, true)
  assert(!restored.calls.some(([cmd]) => cmd === 'new'))
  assert(await restored.studio.shutdown())
})

test('unsupported or invalid high memory requests fail before allocating', async (t) => {
  const { studio, action, calls } = app(t)
  const start = { type: 'start', appId: 'comfyui', autoOpen: false } as const
  for (const gpu of ['L4', 'G4'] as const)
    await assert.rejects(action({ ...start, gpu, highMem: true }), /高内存/)
  await assert.rejects(
    action({ ...start, gpu: 'T4', highMem: 'false' } as unknown as Action),
    /高内存/
  )
  assert.equal(calls.length, 0)
  assert.deepEqual(studio.state.instances, {})
})

test('restart applies node preferences to the same mounted VM and keeps its version', async (t) => {
  const { studio, store, action, calls, launches } = app(t)
  await assert.rejects(action({ type: 'restart', instance: 'missing' }))
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const canvas = latest(studio).session!
  assert.deepEqual(launches[0], {
    gpu: 'L4',
    project: defaults.driveFolder,
    version: canvas.version,
    restart: false,
    custom_nodes: false,
    manager: false,
    restore_deps: false,
    disable_partner_nodes: true
  })
  await action({
    type: 'settings',
    settings: {
      ...studio.state.settings,
      apps: {
        ...studio.state.settings.apps,
        comfyui: { ...studio.state.settings.apps.comfyui, version: 'v1.2.3', customNodes: true }
      }
    }
  })
  assert.equal(store.settings().apps.comfyui.customNodes, true)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('STUDIO_READY')) {
      opts.onLine?.('STUDIO_NODE_WARNING 缺少依赖 · demo')
      await delay(25)
    }
    return run(args, opts)
  }
  await action({ type: 'restart', instance: latest(studio).id })
  assert.equal(latest(studio).phase, 'restarting')
  assert.equal(latest(studio).port, undefined)
  await assert.rejects(action({ type: 'restart', instance: latest(studio).id }))
  await until(() => latest(studio).phase === 'ready')
  assert.deepEqual(launches[1], {
    ...launches[0],
    restart: true,
    custom_nodes: true,
    manager: true,
    restore_deps: true
  })
  assert.equal(latest(studio).warning, '缺少依赖 · demo')
  assert(studio.state.logs.some((l) => l.level === 'warning' && l.text.includes('demo')))
  assert.equal(latest(studio).session, canvas)
  assert.deepEqual(store.read('sessions.json', null), {
    instances: [{ appId: 'comfyui', session: canvas }]
  })
  studio.cli.run = run
  await action({
    type: 'settings',
    settings: {
      ...studio.state.settings,
      apps: {
        ...studio.state.settings.apps,
        comfyui: {
          ...studio.state.settings.apps.comfyui,
          manager: false,
          restoreDeps: false,
          disablePartnerNodes: false
        }
      }
    }
  })
  await action({ type: 'restart', instance: latest(studio).id })
  await until(() => latest(studio).phase === 'ready')
  assert.equal(latest(studio).warning, undefined)
  assert.deepEqual(launches[2], {
    ...launches[1],
    manager: false,
    restore_deps: false,
    disable_partner_nodes: false
  })
  for (const command of ['new', 'drivemount'])
    assert.equal(calls.filter(([c]) => c === command).length, 1)
  assert(!calls.some(([c]) => c === 'stop'))
  assert(calls.filter(([c]) => c === 'exec').every((args) => args[2] === canvas.name))
  await action({ type: 'stop', instance: latest(studio).id })
})
test('failed restart retains the VM for retry, and active downloads block restart', async (t) => {
  const { studio, store, action, calls, enqueue } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const canvas = latest(studio).session!
  await enqueue('hold.pt')
  await assert.rejects(action({ type: 'restart', instance: latest(studio).id }))
  await until(() => !studio.state.queueState)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async () => {
    throw Error('restart failed')
  }
  await action({ type: 'restart', instance: latest(studio).id })
  await until(() => latest(studio).phase === 'recovery')
  assert.equal(latest(studio).error, 'restart failed')
  assert.deepEqual(store.read('sessions.json', null), {
    instances: [{ appId: 'comfyui', session: canvas }]
  })
  assert.equal(latest(studio).port, undefined)
  studio.cli.run = run
  await action({ type: 'restart', instance: latest(studio).id })
  await until(() => latest(studio).phase === 'ready')
  assert.equal(latest(studio).error, undefined)
  assert.equal(latest(studio).session, canvas)
  assert.equal(calls.filter(([c]) => c === 'new').length, 1)
  assert(!calls.some(([c]) => c === 'stop'))
  await action({ type: 'stop', instance: latest(studio).id })
})
test('explicit stop during restart releases the original instance once', async (t) => {
  const { studio, action, calls } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'T4', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('STUDIO_READY')) await delay(1000, undefined, { signal: opts.signal })
    return run(args, opts)
  }
  await action({ type: 'restart', instance: latest(studio).id })
  await action({ type: 'stop', instance: latest(studio).id })
  assert.equal(latest(studio), undefined)
  assert.equal(calls.filter(([c]) => c === 'stop').length, 1)
})
test('downloads require an explicit ready session and never allocate or release one', async (t) => {
  const { studio, calls, tasks, store, enqueue, action } = app(t)
  await assert.rejects(enqueue('no-instance.pt'), /就绪/)
  assert.equal(calls.length, 0)
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  await assert.rejects(enqueue('unknown.pt', 'comfy-0123456789abcdef'), /就绪/)
  await enqueue('a.pt')
  await enqueue('b.pt')
  await until(() => !studio.state.queueState)
  assert.deepEqual(tasks, ['a.pt', 'b.pt'])
  assert(!calls.some(([cmd]) => cmd === 'stop'))
  await action({ type: 'stop', instance: latest(studio).id })
  for (const cmd of ['new', 'drivemount', 'stop'])
    assert.equal(calls.filter((a) => a[0] === cmd).length, 1)
  assert.deepEqual(calls.find((a) => a[0] === 'new')?.slice(3), [])
  assert.equal(
    studio.state.queue.every((a) => a.status === 'done'),
    true
  )
  assert.equal(studio.state.modelCount, 2)
  assert.deepEqual(store.read('sessions.json', null), {})
  for (const cmd of calls.filter((c) => c[0] === 'upload')) assert(!existsSync(cmd[3]))
})
test('canvas owns its VM; downloads do not remount or stop it', async (t) => {
  const { studio, calls, store, action, enqueue } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const name = latest(studio).session!.name
  assert(calls.some((c) => c.join(' ') === `new -s ${name} --gpu L4`))
  await enqueue('test.pt')
  await until(() => studio.state.queue[0].status === 'done' && !studio.state.queueState)
  assert.equal(calls.filter((c) => c[0] === 'drivemount').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'new').length, 1)
  assert(!calls.some((c) => c[0] === 'stop'))
  await action({ type: 'stop', instance: latest(studio).id })
  assert(calls.some((c) => c.join(' ') === 'stop -s ' + name))
  assert.deepEqual(store.read('sessions.json', null), {})
})
test('queue pause, cancel, retry and duplicate handling', async (t) => {
  const { studio, action, enqueue, tasks } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  await action({ type: 'pause' })
  await enqueue('a.pt')
  await assert.rejects(enqueue('a.pt'))
  const id = studio.state.queue[0].id
  await action({ type: 'cancel', id })
  assert.equal(studio.state.queue[0].status, 'cancelled')
  await action({ type: 'retry', id })
  assert.equal(tasks.length, 0)
  await action({ type: 'resume' })
  await until(() => !studio.state.queueState)
  assert.deepEqual(tasks, ['a.pt'])
  await studio.shutdown()
})
test('cancelling during link resolution or upload releases the queue before late replies', async (t) => {
  const { studio, action, enqueue, tasks } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const resolve = studio.models.resolve.bind(studio.models)
  const upload = studio.cli.upload.bind(studio.cli)
  const link = Promise.withResolvers<string>()
  const ticket = Promise.withResolvers<void>()
  studio.models.resolve = () => link.promise
  await enqueue('early.pt')
  const task = studio.state.queue[0]
  assert.equal(task.stage, 'resolving')
  await action({ type: 'cancel', id: task.id })
  await until(() => !studio.state.queueState)
  assert.equal(task.status, 'cancelled')
  studio.models.resolve = resolve
  studio.cli.upload = () => ticket.promise
  await action({ type: 'retry', id: task.id })
  await until(() => task.stage === 'uploading')
  await action({ type: 'cancel', id: task.id })
  await until(() => !studio.state.queueState)
  assert.equal(task.status, 'cancelled')
  studio.cli.upload = upload
  ticket.resolve()
  link.resolve(sample.url)
  await action({ type: 'retry', id: task.id })
  await until(() => !studio.state.queueState)
  assert.deepEqual(tasks, ['early.pt'])
  assert.equal(task.status, 'done')
  await studio.shutdown()
})
test('cancel sends one marker and honours the remote acknowledgement', async (t) => {
  const { studio, action, enqueue, calls } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const exec = studio.cli.exec.bind(studio.cli)
  const ack = Promise.withResolvers<string>()
  studio.cli.exec = (name, script, options, opts) =>
    script === 'download' ? ack.promise : exec(name, script, options, opts)
  await enqueue('slow.pt')
  const [task] = studio.state.queue
  await until(() => task.stage === 'waiting')
  await action({ type: 'cancel', id: task.id })
  await action({ type: 'cancel', id: task.id })
  assert.equal(task.stage, 'cancelling')
  assert.equal(
    calls.filter(([cmd, , , , file]) => cmd === 'upload' && file.endsWith('-cancel')).length,
    1
  )
  ack.resolve('STUDIO_CANCELLED\r\n')
  await until(() => !studio.state.queueState)
  assert.equal(task.status, 'cancelled')
  assert.equal(task.stage, undefined)
  assert.equal(task.error, undefined)
  assert.equal(latest(studio).phase, 'ready')
  await studio.shutdown()
})
test('only new progress extends the idle deadline and a stuck cancel cannot block the queue forever', async (t) => {
  const { studio, action, enqueue, calls } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const exec = studio.cli.exec.bind(studio.cli)
  const upload = studio.cli.upload.bind(studio.cli)
  let report!: (line: string) => void
  let signal!: AbortSignal
  studio.cli.exec = (name, script, options, opts) => {
    if (script !== 'download') return exec(name, script, options, opts)
    signal = opts!.signal!
    report = opts!.onLine!
    report('STUDIO_CONNECTING')
    return new Promise(() => {})
  }
  studio.cli.upload = (...args) => (args[2] === 'cancel' ? new Promise(() => {}) : upload(...args))
  studio.flush()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await enqueue('silent.pt')
  const [task] = studio.state.queue
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(task.stage, 'connecting')
  await enqueue('later.pt')
  t.mock.timers.tick(170_000)
  report('STUDIO_PROGRESS 10 100')
  t.mock.timers.tick(170_000)
  assert.equal(task.stage, 'receiving')
  report('STUDIO_PROGRESS 10 100')
  t.mock.timers.tick(10_000)
  assert.equal(task.stage, 'cancelling')
  report('STUDIO_PROGRESS 20 100')
  t.mock.timers.tick(10_000)
  await new Promise<void>((resolve) => setImmediate(resolve))
  assert.equal(studio.state.queueState, '')
  assert(signal.aborted)
  assert.equal(task.status, 'failed')
  assert.match(task.error!, /3 分钟无进展.*未确认取消/)
  assert.equal(task.received, 10)
  assert.equal(studio.state.queue[1].status, 'queued')
  assert(studio.state.queuePaused)
  assert(!calls.some(([cmd]) => cmd === 'stop'))
  assert.equal(latest(studio).phase, 'ready')
  await studio.shutdown()
})
test('force stop skips the busy kernel, ignores late output and leaves a second VM usable', async (t) => {
  const { studio, action, enqueue, calls, store } = app(t)
  for (let i = 0; i < 2; ++i) {
    await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
    await until(() => latest(studio).phase === 'ready')
  }
  const [first, second] = Object.values(studio.state.instances)
  const exec = studio.cli.exec.bind(studio.cli)
  const late = Promise.withResolvers<string>()
  let report!: (line: string) => void
  let signal!: AbortSignal
  const synced: string[] = []
  studio.cli.exec = (name, script, options, opts) => {
    if (script === 'stop') synced.push(name)
    if (script === 'download' && name === first.id) {
      report = opts!.onLine!
      signal = opts!.signal!
      return late.promise
    }
    return exec(name, script, options, opts)
  }
  await enqueue('stuck.pt', first.id)
  await enqueue('other.pt', second.id)
  const [stuck, other] = studio.state.queue
  await until(() => stuck.stage === 'waiting')
  await assert.rejects(action({ type: 'stop', instance: first.id }), /正在下载/)
  await action({ type: 'cancel', id: stuck.id })
  await action({ type: 'forceStop', instance: first.id })
  await until(() => !studio.state.queueState)
  assert(signal.aborted)
  assert.deepEqual(synced, [])
  assert.deepEqual(
    calls.filter(([cmd]) => cmd === 'stop'),
    [['stop', '-s', first.id]]
  )
  assert.equal(studio.state.instances[first.id], undefined)
  assert.equal(second.phase, 'ready')
  assert.equal(other.status, 'done')
  report('STUDIO_PROGRESS 90 100')
  late.resolve(
    'STUDIO_RESULT ' +
      JSON.stringify({
        path: sample.folder + '/stuck.pt',
        name: 'stuck.pt',
        size: 100,
        sha256: sha,
        source: 'test',
        date: 'now'
      })
  )
  await delay(5)
  assert.equal(stuck.status, 'cancelled')
  assert.equal(stuck.received, 0)
  assert.equal(studio.state.modelCount, 1)
  assert.deepEqual(store.read('sessions.json', null), {
    instances: [{ appId: second.appId, session: second.session }]
  })
  await studio.shutdown()
  assert.deepEqual(synced, [second.id])
})
test('failed force stop preserves the VM and does not claim the download was cancelled', async (t) => {
  const { studio, action, store, enqueue } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const { id: instance } = latest(studio)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('STUDIO_RESULT')) return new Promise(() => {})
    if (args[0] === 'stop') throw Error('offline')
    return run(args, opts)
  }
  await enqueue('stuck.pt')
  const [task] = studio.state.queue
  await until(() => task.stage === 'waiting')
  await action({ type: 'forceStop', instance })
  await until(() => !studio.state.queueState)
  assert.equal(task.status, 'failed')
  assert.match(task.error!, /下载可能仍在运行/)
  assert.equal(latest(studio).phase, 'recovery')
  assert.match(latest(studio).error!, /可能仍在计费/)
  assert.equal(store.sessions(applications).owned[0].session.name, instance)
  studio.cli.run = run
  await action({ type: 'forceStop', instance })
  assert.equal(studio.busy, false)
  assert.deepEqual(store.read('sessions.json', null), {})
})
test('failure to release is persisted and cannot be cleared using only the app ID', async (t) => {
  const { studio, action, store, calls } = app(t)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (['drivemount', 'stop'].includes(args[0])) throw Error('offline')
    return run(args, opts)
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'G4', autoOpen: false })
  await until(() => latest(studio).phase === 'recovery')
  const name = latest(studio).session!.name
  assert(readFileSync(join(store.root, 'sessions.json'), 'utf8').includes(name))
  await assert.rejects(action({ type: 'stop', instance: 'comfyui' }), /不存在/)
  assert.equal(calls.filter((c) => c[0] === 'new').length, 1)
  assert.equal(await studio.shutdown(), false)
  studio.cli.run = run
  assert.equal(await studio.shutdown(), true)
  assert.deepEqual(store.read('sessions.json', null), {})
})
test('balance guard; startup cancellation finishes allocation then releases', async (t) => {
  const { studio, calls, action } = app(t)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async () => usage.replace('1,234.56', '0')
  await action({ type: 'start', appId: 'comfyui', gpu: 'G4', autoOpen: false })
  await until(() => latest(studio).phase === 'idle')
  assert(!studio.busy)
  studio.cli.run = async (args, opts) => {
    if (args[0] === 'new') await delay(40)
    return run(args, opts)
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'creating')
  await action({ type: 'stop', instance: latest(studio).id })
  assert.deepEqual(
    calls.filter((a) => !['usage', 'sessions'].includes(a[0])).map((a) => a[0]),
    ['new', 'stop']
  )
})
test('CLI uses the installed profile and keeps only temporary files under the app root', (t) => {
  const { store, studio } = app(t)
  assert.equal(studio.cli.bin, 'colab')
  assert.equal(existsSync(join(store.root, 'cli')), false)
  const env = studio.cli.env()
  for (const name of [
    'HOME',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME'
  ])
    assert.equal(env[name], process.env[name], name)
  for (const name of ['TMPDIR', 'TMP', 'TEMP']) assert.equal(env[name], store.temp)
  assert(env.PATH?.startsWith(process.env.PATH || ''))
  studio.state.settings.cli = join(store.root, 'tools', 'colab')
  assert.equal(studio.cli.env().PATH?.split(delimiter)[0], join(store.root, 'tools'))
  assert(!env.CIVITAI_API_KEY)
})

test('an expired CLI login never opens a browser or asks the app for a code', async (t) => {
  const { store } = app(t)
  let prompts = 0
  const cli = new Cli(
    store,
    () => store.settings(),
    resolve('cloud'),
    () => {
      prompts++
    },
    () => {
      prompts++
    }
  )
  const request = [
    "console.error('https://accounts.google.com/test?token=dummy')",
    "process.stdout.write('Enter the authorization code: ')",
    'setTimeout(() => process.exit(1), 1500)'
  ].join(';')
  await assert.rejects(
    cli.run(['-e', request], { timeout: 3000 }, process.execPath),
    (error: Error) => error.message.includes('colab usage') && !error.message.includes('dummy')
  )
  assert.equal(prompts, 0)
})

test('storage and interrupted downloads survive restart safely', (t) => {
  const { store } = app(t)
  store.write('downloads.json', [
    { ...sample, status: 'running' },
    { ...sample, status: 'queued' }
  ])
  const restored = new Studio(
    store,
    { mode: 'none', read: async () => '', set: async () => {} },
    resolve('cloud'),
    { open: () => {}, notify: () => {}, folder: () => {} }
  )
  restored.flush()
  assert.equal(restored.state.queue[0].status, 'failed')
  assert.equal(restored.state.queuePaused, true)
})

test('settings and renderer snapshots never return the submitted API key', async (t) => {
  const { action, store, studio } = app(t)
  const dummy = 'not-a-live-key'
  await action({ type: 'settings', settings: { ...studio.state.settings, gpu: 'G4' }, key: dummy })
  assert.equal(store.settings().gpu, 'G4')
  assert(!JSON.stringify(studio.state).includes(dummy))
  assert(!readFileSync(join(store.root, 'settings.json'), 'utf8').includes(dummy))
  await assert.rejects(
    action({ type: 'settings', settings: { ...studio.state.settings, driveFolder: '../x' } })
  )
})
test('a cancelled Drive consent stops only the pending assignment', async (t) => {
  const { studio, calls, action } = app(t)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (args[0] === 'drivemount') throw Error('Cancelled')
    return run(args, opts)
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: true })
  await until(() => !studio.busy)
  const stops = calls.filter((c) => c[0] === 'stop')
  assert.equal(stops.length, 1)
  assert.equal(stops[0][2], calls.find((c) => c[0] === 'new')![2])
  assert.equal(latest(studio).phase, 'idle')
})
test('rebuilds per-model JSON cache from multiple remote records', async (t) => {
  const { studio, action, store } = app(t)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('STUDIO_INDEXED'))
      return (
        ['a', 'b']
          .map(
            (name) =>
              'STUDIO_MODEL ' +
              JSON.stringify({
                path: 'loras/' + name,
                name,
                size: 1,
                sha256: sha,
                source: 'example.org',
                date: 'now'
              })
          )
          .join('\r\n') + '\nSTUDIO_INDEXED'
      )
    return run(args, opts)
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  assert.equal(studio.state.modelCount, 2)
  assert.equal(store.read<unknown[]>('models.json', []).length, 2)
  assert.equal(await studio.shutdown(), true)
})

const definitions = {
  ...applications,
  demo: {
    name: 'Demo',
    sessionPrefix: 'demo',
    script: 'demo',
    remotePort: 9000,
    preferences: () => ({ port: 9001 }),
    launchOptions: (session, _settings, restart) => ({ folder: session.folder, restart }),
    probe: async () => {}
  }
} satisfies Record<string, Application>

test('concurrent tunnels cannot probe or forward another app on the same preferred port', async (t) => {
  const { studio, store } = app(t)
  const forwards: string[] = []
  const probed: number[] = []
  studio.cli.spawn = (_bin, args) => {
    forwards.push(args[args.indexOf('-L') + 1])
    const child = new ChildProcess() as ChildProcessWithoutNullStreams
    child.stderr = new PassThrough()
    return child
  }
  const first = new Tunnel(
    store,
    studio.cli,
    { ...applications.comfyui, probe: async (port) => probed.push(port) },
    () => {}
  )
  const second = new Tunnel(
    store,
    studio.cli,
    { ...definitions.demo, probe: async (port) => probed.push(port) },
    () => {}
  )
  const { signal } = new AbortController()
  try {
    const port = await first.connect('comfy-0123456789abcdef', 0, signal)
    const other = await second.connect('demo-0123456789abcdef', port, signal)
    assert.notEqual(port, other)
    assert.deepEqual(probed, [port, other])
    assert.deepEqual(forwards, [
      `127.0.0.1:${port}:127.0.0.1:8188`,
      `127.0.0.1:${other}:127.0.0.1:9000`
    ])
  } finally {
    first.close()
    second.close()
  }
})

test('cancelling an app queued for Drive authorization leaves the first allocation alone', async (t) => {
  const { studio, action, calls } = app(t, definitions)
  const run = studio.cli.run.bind(studio.cli)
  let unblock!: () => void
  const pending = new Promise<void>((resolve) => {
    unblock = resolve
  })
  studio.cli.run = async (args, opts) => {
    if (args[0] === 'drivemount') await pending
    return run(args, opts)
  }
  await action({ type: 'start', appId: 'comfyui', gpu: 'L4', autoOpen: false })
  await until(() => latest(studio).phase === 'mounting')
  await action({ type: 'start', appId: 'demo', gpu: 'CPU', autoOpen: false })
  await action({ type: 'stop', instance: latest(studio, 'demo').id })
  assert.equal(latest(studio, 'demo'), undefined)
  unblock()
  await until(() => latest(studio).phase === 'ready')
  assert.equal(calls.filter(([cmd]) => cmd === 'new').length, 1)
  assert.equal(await studio.shutdown(), true)
})

test('two applications run independently and only the chosen VM handles the download', async (t) => {
  const { studio, store, action, calls, enqueue } = app(t, definitions)
  const exec = studio.cli.exec.bind(studio.cli)
  let launches = 0
  studio.cli.exec = async (name, script, options, opts) => {
    if (typeof script === 'object' && script.start === 'demo') {
      assert.match(name, /^demo-/)
      assert.deepEqual(options, { folder: defaults.driveFolder, restart: launches++ > 0 })
      return 'STUDIO_READY'
    }
    return exec(name, script, options, opts)
  }
  await assert.rejects(action({ type: 'start', appId: '__proto__', gpu: 'CPU', autoOpen: false }))
  await Promise.all(
    ['comfyui', 'demo'].map((appId) => action({ type: 'start', appId, gpu: 'L4', autoOpen: false }))
  )
  const comfyui = latest(studio)
  const demo = latest(studio, 'demo')
  await until(() => comfyui.phase === 'ready' && demo.phase === 'ready')
  assert.equal(comfyui.port, 8188)
  assert.equal(demo.port, 9001)
  assert.equal(calls.filter(([cmd]) => cmd === 'new').length, 2)
  assert.deepEqual(store.sessions(definitions).owned, [
    { appId: 'comfyui', session: comfyui.session },
    { appId: 'demo', session: demo.session }
  ])
  await enqueue('demo.pt', demo.session!.name)
  await assert.rejects(action({ type: 'stop', instance: latest(studio, 'demo').id }), /正在下载/)
  await action({ type: 'stop', instance: latest(studio).id })
  await until(() => !studio.state.queueState)
  assert.equal(studio.state.queue[0].status, 'done')
  assert.equal(calls.find(([cmd]) => cmd === 'upload')?.[2], demo.session!.name)
  assert.equal(comfyui.phase, 'idle')
  assert.equal(demo.phase, 'ready')
  await action({ type: 'restart', instance: latest(studio, 'demo').id })
  await until(() => demo.phase === 'ready')
  assert.equal(launches, 2)
  assert.equal(await studio.shutdown(), true)
  assert.equal(calls.filter(([cmd]) => cmd === 'stop').length, 2)
  assert.deepEqual(store.read('sessions.json', null), {})
})

test('same-app instances own independent lifecycles, download locks and durable identities', async (t) => {
  const { studio, store, calls, action, enqueue } = app(t)
  await Promise.all(
    ['主画布', '测试画布'].map((label) =>
      action({ type: 'start', appId: 'comfyui', label, gpu: 'L4', autoOpen: false })
    )
  )
  const [first, second] = Object.values(studio.state.instances)
  await until(() => first.phase === 'ready' && second.phase === 'ready')
  assert.notEqual(first.id, second.id)
  assert.equal(first.session?.name, first.id)
  assert.equal(second.session?.name, second.id)
  assert.equal(calls.filter(([cmd]) => cmd === 'new').length, 2)
  assert.equal(calls.filter(([cmd]) => cmd === 'drivemount').length, 2)
  const snapshot = store.read('sessions.json', {})
  await enqueue('only-second.pt', second.id)
  await assert.rejects(action({ type: 'restart', instance: second.id }), /正在下载/)
  await assert.rejects(action({ type: 'stop', instance: second.id }), /正在下载/)
  await action({ type: 'restart', instance: first.id })
  await until(() => first.phase === 'ready' && !studio.state.queueState)
  assert.equal(calls.find(([cmd]) => cmd === 'upload')?.[2], second.id)
  assert.equal(studio.state.logs.find((l) => l.text.includes('原实例重启'))?.instance, first.id)
  assert.equal(studio.state.logs.find((l) => l.text.includes('开始下载'))?.instance, second.id)
  await action({ type: 'stop', instance: first.id })
  await assert.rejects(action({ type: 'stop', instance: first.id }), /不存在/)
  assert.equal(second.phase, 'ready')
  assert.equal(calls.filter(([cmd]) => cmd === 'stop').length, 1)
  assert.equal(calls.find(([cmd]) => cmd === 'stop')?.[2], first.id)
  assert.deepEqual(Object.keys(studio.state.instances), [second.id])
  assert.equal(await studio.shutdown(), true)

  const restored = app(t, applications, (s) => s.write('sessions.json', snapshot))
  const recovered = Object.values(restored.studio.state.instances)
  assert.deepEqual(
    recovered.map((item) => item.id),
    [first.id, second.id]
  )
  assert.deepEqual(
    recovered.map((item) => item.label),
    ['主画布', '测试画布']
  )
  assert(recovered.every((item) => item.phase === 'recovery'))
  await restored.action({ type: 'reconnect', instance: second.id })
  await until(() => recovered[1].phase === 'ready')
  assert.equal(recovered[0].phase, 'recovery')
  assert(!restored.calls.some(([cmd]) => cmd === 'new'))
  assert(await restored.studio.shutdown())
  assert.equal(restored.calls.filter(([cmd]) => cmd === 'stop').length, 2)
})

test('session restore refuses duplicate IDs and invalid labels before any VM command', async (t) => {
  const { action, calls, store } = app(t)
  await assert.rejects(
    action({ type: 'start', appId: 'comfyui', label: 'a'.repeat(33), gpu: 'L4', autoOpen: false })
  )
  const row = {
    appId: 'comfyui',
    session: {
      name: 'comfy-0123456789abcdef',
      gpu: 'CPU',
      since: 123,
      folder: 'Project',
      mounted: true
    }
  }
  store.write('sessions.json', { instances: [row, row] })
  assert.throws(() => store.sessions(applications), /重复/)
  assert.equal(calls.length, 0)
})

test('shutdown releases all recovered VMs and keeps only unconfirmed ones for retry', async (t) => {
  const fields = { gpu: 'T4', since: 123, folder: 'Comfy-Colab', mounted: true }
  const comfyui = { ...fields, name: 'comfy-0123456789abcdef' }
  const demo = { ...fields, name: 'demo-abcdef0123456789' }
  const { studio, calls, store } = app(t, definitions, (storage) => {
    storage.write('sessions.json', { apps: { comfyui, demo } })
  })
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (args[0] === 'stop' && args[2] === demo.name) throw Error('offline')
    return run(args, opts)
  }
  assert.equal(await studio.shutdown(), false)
  assert.equal(latest(studio), undefined)
  assert.equal(latest(studio, 'demo').phase, 'recovery')
  assert.deepEqual(store.read('sessions.json', null), {
    instances: [{ appId: 'demo', session: { ...demo, stage: 'stopping' } }]
  })
  studio.cli.run = run
  assert.equal(await studio.shutdown(), true)
  assert.deepEqual(
    calls.filter(([cmd]) => cmd === 'stop').map((args) => args[2]),
    [comfyui.name, demo.name]
  )
  assert.deepEqual(store.read('sessions.json', null), {})
})

test('a queued download never switches VMs until reassigned, even for the same app', async (t) => {
  const { studio, action, enqueue, calls, tasks } = app(t)
  const start = async () => {
    await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
    await until(() => latest(studio).phase === 'ready')
    return latest(studio).session!.name
  }
  const first = await start()
  await action({ type: 'pause' })
  await enqueue('queued.pt')
  await action({ type: 'stop', instance: latest(studio).id })
  const second = await start()
  assert.notEqual(first, second)
  await action({ type: 'resume' })
  await until(() => studio.state.queuePaused)
  assert.deepEqual(tasks, [])
  const id = studio.state.queue[0].id
  await assert.rejects(action({ type: 'assign', id, instance: first }))
  await action({ type: 'assign', id, instance: second })
  await action({ type: 'resume' })
  await until(() => !studio.state.queueState)
  assert.deepEqual(tasks, ['queued.pt'])
  assert.equal(calls.find(([cmd]) => cmd === 'upload')?.[2], second)
  await studio.shutdown()
})

test('project files can use subdirectories or the root without entering the model index', async (t) => {
  const { studio, action, enqueue } = app(t)
  await action({ type: 'start', appId: 'comfyui', gpu: 'CPU', autoOpen: false })
  await until(() => latest(studio).phase === 'ready')
  const instance = latest(studio).session!.name
  const file = (folder: string, name: string) =>
    action({
      type: 'enqueue',
      instance,
      selection: { ...sample, destination: 'file', folder, name }
    })
  for (const folder of ['../x', 'metadata/models', 'x//y', '/abs', 'x\\y', '.secret'])
    await assert.rejects(file(folder, 'config.json'))
  await file('datasets/样本', 'config.json')
  await file('', 'README')
  await until(() => !studio.state.queueState)
  assert(studio.state.queue.every((task) => task.status === 'done'))
  assert.equal(studio.state.modelCount, 0)
  await action({ type: 'pause' })
  await enqueue('same.pt')
  await assert.rejects(file('comfyui/metadata/models', 'file.json'), /索引/)
  await assert.rejects(file('comfyui/models/loras/风格', 'same.pt'), /相同保存路径/)
  await file('loras/风格', 'same.pt')
  await studio.shutdown()
})

test('legacy settings, canvas and leftover CPU are recoverable without allocating any VM', async (t) => {
  const canvas = {
    name: 'comfy-0123456789abcdef',
    gpu: 'T4',
    mounted: true,
    folder: 'Old',
    since: 123,
    version: 'v0.48.0'
  }
  const cpu = {
    name: 'comfy-dl-0123456789abcdef',
    gpu: 'CPU',
    mounted: true,
    folder: 'Old',
    since: 456
  }
  const { studio, action, store, calls } = app(t, definitions, (storage) => {
    storage.write('settings.json', {
      customNodes: true,
      port: 9123,
      version: 'v0.48.0',
      driveFolder: 'Old',
      reuse: false
    })
    storage.write('sessions.json', { canvas, cpu })
  })
  assert.equal(studio.state.settings.apps.comfyui.customNodes, true)
  assert.equal(studio.state.settings.apps.comfyui.port, 9123)
  assert.equal(latest(studio).phase, 'recovery')
  assert.equal(latest(studio, 'demo'), undefined)
  await action({ type: 'retryStop' })
  assert.deepEqual(store.read('sessions.json', null), {
    instances: [{ appId: 'comfyui', session: { ...canvas, endpoint: 'vm-' + canvas.name } }]
  })
  await action({ type: 'reconnect', instance: latest(studio).id })
  await until(() => latest(studio).phase === 'ready')
  assert.equal(latest(studio).port, 9123)
  await action({ type: 'settings', settings: studio.state.settings })
  assert.deepEqual(store.settings(), studio.state.settings)
  assert.equal(await studio.shutdown(), true)
  assert.deepEqual(
    calls.filter(([cmd]) => cmd === 'stop').map((args) => args[2]),
    [cpu.name, canvas.name]
  )
  assert(!calls.some(([cmd]) => cmd === 'new'))
  store.write('sessions.json', { apps: { demo: canvas } })
  assert.throws(() => store.sessions(definitions))
})
