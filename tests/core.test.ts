import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { catalog, parseSource, Models } from '../src/main/models'
import { Store, checkPath } from '../src/main/storage'
import { Cli, parseUsage, scrub } from '../src/main/cli'
import { Studio } from '../src/main/studio'
import type { Action, Selection } from '../src/shared/types'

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
async function until(ok: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (ok()) return
    await delay(5)
  }
  assert.fail('Operation timed out')
}
function app(t: import('node:test').TestContext) {
  const dir = resolve('.smoke/test')
  mkdirSync(dir, { recursive: true })
  const root = mkdtempSync(join(dir, 'case-'))
  const store = new Store(root)
  const vault = { mode: 'none' as const, read: async () => '', set: async () => {} }
  const studio = new Studio(store, vault, resolve('cloud'), {
    open: () => {},
    notify: () => {},
    folder: () => {}
  })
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
    if (args[0] === 'exec' && opts?.input) {
      const text = opts.input
      const data = JSON.parse(
        JSON.parse(text.split('\n')[1].slice('studio_options=json.loads('.length, -1))
      )
      if (text.includes('STUDIO_INDEXED')) return 'STUDIO_INDEXED'
      if (text.includes('STUDIO_READY')) {
        assert(text.includes('def stop_server('))
        assert(!text.includes('flush_and_unmount'))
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
            path: data.folder + '/' + data.name
          })
        )
      }
    }
    return ''
  }
  studio.tunnel.connect = async () => 8188
  studio.poll = async () => {}
  const action = (a: Action) => studio.action(a)
  const enqueue = (name: string) => action({ type: 'enqueue', selection: { ...sample, name } })
  return { studio, store, calls, tasks, launches, action, enqueue }
}
test('restart applies node preferences to the same mounted VM and keeps its version', async (t) => {
  const { studio, store, action, calls, launches } = app(t)
  await assert.rejects(action({ type: 'restart' }))
  await action({ type: 'start', gpu: 'L4', autoOpen: false })
  await until(() => studio.state.phase === 'ready')
  const canvas = studio.state.canvas!
  assert.deepEqual(launches[0], {
    gpu: 'L4',
    project: 'Comfy-Colab',
    version: canvas.version,
    restart: false,
    custom_nodes: false,
    manager: false,
    restore_deps: false,
    disable_partner_nodes: true
  })
  await action({
    type: 'settings',
    settings: { ...studio.state.settings, version: 'v1.2.3', customNodes: true }
  })
  assert.equal(store.settings().customNodes, true)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('STUDIO_READY')) {
      opts.onLine?.('STUDIO_NODE_WARNING 缺少依赖 · demo')
      await delay(25)
    }
    return run(args, opts)
  }
  await action({ type: 'restart' })
  assert.equal(studio.state.phase, 'restarting')
  assert.equal(studio.state.port, undefined)
  await assert.rejects(action({ type: 'restart' }))
  await until(() => studio.state.phase === 'ready')
  assert.deepEqual(launches[1], {
    ...launches[0],
    restart: true,
    custom_nodes: true,
    manager: true,
    restore_deps: true
  })
  assert.equal(studio.state.nodeWarning, '缺少依赖 · demo')
  assert(studio.state.logs.some((l) => l.level === 'warning' && l.text.includes('demo')))
  assert.equal(studio.state.canvas, canvas)
  assert.deepEqual(store.read('sessions.json', null), { canvas })
  studio.cli.run = run
  await action({
    type: 'settings',
    settings: {
      ...studio.state.settings,
      manager: false,
      restoreDeps: false,
      disablePartnerNodes: false
    }
  })
  await action({ type: 'restart' })
  await until(() => studio.state.phase === 'ready')
  assert.equal(studio.state.nodeWarning, undefined)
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
  await action({ type: 'stop' })
})
test('failed restart retains the VM for retry, and active downloads block restart', async (t) => {
  const { studio, store, action, calls, enqueue } = app(t)
  await action({ type: 'start', gpu: 'CPU', autoOpen: false })
  await until(() => studio.state.phase === 'ready')
  const canvas = studio.state.canvas!
  await enqueue('hold.pt')
  await assert.rejects(action({ type: 'restart' }))
  await until(() => !studio.state.queueState)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async () => {
    throw Error('restart failed')
  }
  await action({ type: 'restart' })
  await until(() => studio.state.phase === 'recovery')
  assert.equal(studio.state.error, 'restart failed')
  assert.deepEqual(store.read('sessions.json', null), { canvas })
  assert.equal(studio.state.port, undefined)
  studio.cli.run = run
  await action({ type: 'restart' })
  await until(() => studio.state.phase === 'ready')
  assert.equal(studio.state.error, undefined)
  assert.equal(studio.state.canvas, canvas)
  assert.equal(calls.filter(([c]) => c === 'new').length, 1)
  assert(!calls.some(([c]) => c === 'stop'))
  await action({ type: 'stop' })
})
test('explicit stop during restart releases the original instance once', async (t) => {
  const { studio, action, calls } = app(t)
  await action({ type: 'start', gpu: 'T4', autoOpen: false })
  await until(() => studio.state.phase === 'ready')
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (opts?.input?.includes('STUDIO_READY')) await delay(1000, undefined, { signal: opts.signal })
    return run(args, opts)
  }
  await action({ type: 'restart' })
  await action({ type: 'stop' })
  assert.equal(studio.state.phase, 'idle')
  assert.equal(calls.filter(([c]) => c === 'stop').length, 1)
})
test('CPU queue is serial and uses one mount; ticket and session are cleaned', async (t) => {
  const { studio, calls, tasks, store, enqueue } = app(t)
  await enqueue('a.pt')
  await enqueue('b.pt')
  await until(() => !studio.busy)
  assert.deepEqual(tasks, ['a.pt', 'b.pt'])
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
  await action({ type: 'start', gpu: 'L4', autoOpen: false })
  await until(() => studio.state.phase === 'ready')
  const name = studio.state.canvas!.name
  assert(calls.some((c) => c.join(' ') === `new -s ${name} --gpu L4`))
  await enqueue('test.pt')
  await until(() => studio.state.queue[0].status === 'done' && !studio.state.queueState)
  assert.equal(calls.filter((c) => c[0] === 'drivemount').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'new').length, 1)
  assert(!calls.some((c) => c[0] === 'stop'))
  await action({ type: 'stop' })
  assert(calls.some((c) => c.join(' ') === 'stop -s ' + name))
  assert.deepEqual(store.read('sessions.json', null), {})
})
test('queue pause, cancel, retry and duplicate handling', async (t) => {
  const { studio, action, enqueue, tasks } = app(t)
  await action({ type: 'pause' })
  await enqueue('a.pt')
  await assert.rejects(enqueue('a.pt'))
  const id = studio.state.queue[0].id
  await action({ type: 'cancel', id })
  assert.equal(studio.state.queue[0].status, 'cancelled')
  await action({ type: 'retry', id })
  assert.equal(tasks.length, 0)
  await action({ type: 'resume' })
  await until(() => !studio.busy)
  assert.deepEqual(tasks, ['a.pt'])
})
test('failure to release is persisted and blocks new assignment until retried', async (t) => {
  const { studio, action, store, calls } = app(t)
  const run = studio.cli.run.bind(studio.cli)
  studio.cli.run = async (args, opts) => {
    if (['drivemount', 'stop'].includes(args[0])) throw Error('offline')
    return run(args, opts)
  }
  await action({ type: 'start', gpu: 'G4', autoOpen: false })
  await until(() => studio.state.phase === 'recovery')
  const name = studio.state.canvas!.name
  assert(readFileSync(join(store.root, 'sessions.json'), 'utf8').includes(name))
  await assert.rejects(action({ type: 'start', gpu: 'CPU', autoOpen: false }))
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
  await action({ type: 'start', gpu: 'G4', autoOpen: false })
  await until(() => studio.state.phase === 'idle')
  assert(!studio.busy)
  studio.cli.run = async (args, opts) => {
    if (args[0] === 'new') await delay(40)
    return run(args, opts)
  }
  await action({ type: 'start', gpu: 'CPU', autoOpen: false })
  await until(() => studio.state.phase === 'creating')
  await action({ type: 'stop' })
  assert.deepEqual(
    calls.filter((a) => a[0] !== 'usage').map((a) => a[0]),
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
  await action({ type: 'start', gpu: 'L4', autoOpen: true })
  await until(() => !studio.busy)
  const stops = calls.filter((c) => c[0] === 'stop')
  assert.equal(stops.length, 1)
  assert.equal(stops[0][2], calls.find((c) => c[0] === 'new')![2])
  assert.equal(studio.state.phase, 'idle')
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
  await action({ type: 'start', gpu: 'CPU', autoOpen: false })
  await until(() => studio.state.phase === 'ready')
  assert.equal(studio.state.modelCount, 2)
  assert.equal(store.read<unknown[]>('models.json', []).length, 2)
  assert.equal(await studio.shutdown(), true)
})
