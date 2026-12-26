import { _electron } from 'playwright-core'
import { mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { resolve, join } from 'node:path'
import assert from 'node:assert/strict'

// Use Node as a stand-in CLI. Each subcommand is a local mock program in the CLI cwd.
const home = resolve('.smoke')
const root = join(home, '.colab')
const tmp = join(root, 'tmp')
mkdirSync(tmp, { recursive: true })
for (const file of ['downloads', 'sessions', 'models'])
  rmSync(join(root, file + '.json'), { force: true })
const mock = (name, code) => writeFileSync(join(tmp, name), code)
const account = `
const fs = require('fs')
const data=JSON.parse(fs.readFileSync('../sessions.json','utf8'))
const local=(data.instances || []).map(row=>row.session)
if(data.canvas) local.push(data.canvas)
const external=fs.existsSync('external.json') ? JSON.parse(fs.readFileSync('external.json','utf8')) : []
`
const setExternal = (rows) => writeFileSync(join(tmp, 'external.json'), JSON.stringify(rows))
setExternal([])
mock(
  'sessions',
  account +
    `
const rows=local.map(row=>'['+row.name+'] vm-'+row.name+' | Hardware: '+row.gpu+' | Shape: Standard | Variant: GPU').concat(external)
console.log(rows.join('\\n') || '[colab] No active sessions found on server.')
`
)
const mockUsage = (balance) =>
  mock(
    'usage',
    `const profile = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME
if (profile !== ${JSON.stringify(home)}) {
  console.log('Enter the authorization code: ')
  process.exit(1)
}
${account}
const count=local.length+external.length
console.log('Current balance: ${balance} compute units\\nUsage rate: '+(count*2.3).toFixed(2)+'/hr\\nActive assignments: '+count)`
  )
mockUsage(123.45)
mock('status', "console.log('Running')")
mock('new', `console.log('Created mock runtime')`)
mock(
  'drivemount',
  `process.stdout.write("Press Enter after you have granted access... ");process.stdin.once("data",()=>process.exit(0))`
)
mock(
  'stop',
  account +
    `
fs.writeFileSync('stopped',process.argv[3])
fs.writeFileSync('external.json',JSON.stringify(external.filter(row=>!row.includes('] '+process.argv[3]+' |'))))
`
)
mock('upload', `require('fs').readFileSync(process.argv[4])`)
mock(
  'exec',
  `
const read=require('fs').readFileSync(0,"utf-8");
if(read.includes('STUDIO_READY')){
 const opt=JSON.parse(JSON.parse(read.split('\\n')[1].slice('studio_options=json.loads('.length,-1)))
 require('fs').writeFileSync('restart.json',JSON.stringify(opt))
 if (opt.restart) setTimeout(()=>{ console.error("mock restart failure"); process.exitCode=1 }, 500)
 else {
   console.log(opt.instance ? "STUDIO_OUTPUT ai-toolkit/output" : "STUDIO_OUTPUT comfyui/output/20261224-120000-"+process.argv[3].slice(-16))
   console.log("STUDIO_DISK 120000000000 97000000000")
   console.log("STUDIO_READY")
 }
}
if(read.includes('STUDIO_INDEXED'))console.log('STUDIO_INDEXED')
if(read.includes('STUDIO_RESULT')){
 const opt=JSON.parse(JSON.parse(read.split('\\n')[1].slice('studio_options=json.loads('.length,-1)))
 if (opt.name === 'stuck.safetensors') {
   console.log('STUDIO_CONNECTING')
   setTimeout(()=>process.exit(1), 30000)
   return
 }
 console.log('STUDIO_PROGRESS 350 500');
 setTimeout(()=>console.log("STUDIO_RESULT "+JSON.stringify({size:500,sha256:"abc",name:opt.name,path:opt.folder+'/'+opt.name,date:'now',source:'mock'})),500)
}
`
)
writeFileSync(
  join(root, 'settings.json'),
  JSON.stringify({ cli: process.execPath, theme: 'light', autoOpen: false })
)
const canvas = {
  name: 'comfy-0123456789abcdef',
  gpu: 'L4',
  since: Date.now(),
  folder: 'Comfy-Colab',
  mounted: true
}
const interrupted = ['mounting', 'installing', 'stopping'].map((stage, i) => ({
  appId: 'comfyui',
  label: ['待授权', '待安装', '待释放'][i],
  session: { ...canvas, name: 'comfy-000000000000000' + i, stage, mounted: i !== 0 }
}))
writeFileSync(join(root, 'sessions.json'), JSON.stringify({ canvas, instances: interrupted }))
const env = { ...process.env, HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home }
delete env.CIVITAI_API_KEY
delete env.ELECTRON_RUN_AS_NODE
const binary = process.env.TEST_BINARY
const args = [...(binary ? [] : ['.']), '--user-data-dir=' + join(root, 'electron')]
const app = await _electron.launch({
  args,
  ...(binary ? { executablePath: binary } : {}),
  env,
  timeout: 15000
})
const errors = []
try {
  const page = await app.firstWindow({ timeout: 12000 })
  page.setDefaultTimeout(10000)
  page.on('pageerror', (e) => errors.push(e.message))
  const wait = (t) => page.getByText(t, { exact: true }).first().waitFor()
  const click = (t) => page.getByText(t, { exact: true }).first().click()
  const shot = async (name) => {
    await page.waitForTimeout(260)
    await page.screenshot({ path: join(home, name + '.png'), scale: 'css' })
  }
  const buttons = (name) => page.getByRole('button', { name, exact: true })
  await buttons('重启 ComfyUI').waitFor()
  await page.waitForFunction(async () => !!(await window.studio.state()).sessionsTime)
  await shot('recovery')
  for (const [index, { session }] of interrupted.entries()) {
    const card = page.locator('[data-instance="' + session.name + '"]')
    if (index < 2) {
      await card.getByRole('button', { name: index ? '继续安装' : '继续挂载' }).click()
      await wait('确认继续')
      await click('取消')
    }
    await card
      .getByRole('button', { name: index === 2 ? '重试停止' : '停止实例', exact: true })
      .click()
    await click('确认停止')
    await card.waitFor({ state: 'detached' })
  }
  await app.evaluate(() => {
    globalThis.fetch = async (url) => {
      if (!url.startsWith('https://api.github.com/repos/Comfy-Org/ComfyUI/releases'))
        throw Error('Unexpected URL')
      if (!globalThis.mockReleases) return new Response(null, { status: 503 })
      const release = (tag_name) => ({ tag_name, draft: false, prerelease: false })
      return Response.json(
        url.endsWith('/latest')
          ? release('v1.0.1')
          : [release('v1.0.0'), release('v0.49.0'), release('v0.48.0')]
      )
    }
  })
  await click('设置')
  const appVersion = await app.evaluate(({ app }) => app.getVersion())
  await page
    .locator('.prefs .hint')
    .filter({ hasText: 'Colab Studio ' + appVersion })
    .waitFor()
  const version = page.getByRole('combobox', { name: 'ComfyUI 版本', exact: true })
  const customVersion = page.getByRole('textbox', { name: 'ComfyUI 版本号' })
  assert.equal(await version.inputValue(), 'v0.49.0')
  await wait('版本列表加载失败，重试')
  await version.selectOption('manual')
  await customVersion.fill('main')
  assert(await buttons('保存更改').isDisabled())
  await customVersion.fill('v0.47.0')
  assert(await buttons('保存更改').isEnabled())
  await app.evaluate(() => {
    globalThis.mockReleases = true
  })
  await click('版本列表加载失败，重试')
  await version.locator('option[value="v1.0.0"]').waitFor({ state: 'attached' })
  assert.equal(await customVersion.inputValue(), 'v0.47.0')
  await shot('version-settings')
  await version.selectOption('latest')
  const toggle = (name) => page.getByRole('switch', { name })
  assert.equal(await toggle('启用自定义节点').isChecked(), false)
  assert.equal(await toggle('启用 ComfyUI Manager').count(), 0)
  await toggle('启用自定义节点').click()
  for (const name of ['启用 ComfyUI Manager', '自动恢复扩展依赖', '禁用付费 API 节点'])
    assert.equal(await toggle(name).isChecked(), true)
  await shot('nodes')
  await page.getByLabel('AI Toolkit 本地端口').fill('9867')
  await click('保存更改')
  await wait('已保存')
  await click('工作台')
  await buttons('重启 ComfyUI').click()
  await wait('重启 ComfyUI？')
  await shot('restart')
  await click('确认重启')
  await wait('重启中')
  await wait('连接中断')
  const recovered = JSON.parse(readFileSync(join(root, 'sessions.json'))).instances[0].session
  assert.equal(recovered.name, canvas.name)
  assert.equal(recovered.version, 'v1.0.1')
  const restart = JSON.parse(readFileSync(join(tmp, 'restart.json')))
  assert(restart.restart && restart.manager && restart.custom_nodes && restart.restore_deps)
  await buttons('停止实例').click()
  await click('确认停止')
  await wait('暂无实例')
  assert.equal(await page.evaluate(async () => (await window.studio.state()).home), root)
  await wait('已连接')
  await page.getByTitle('刷新实例、用量和资源').click()
  await page.waitForFunction(async () => !(await window.studio.state()).refreshing)
  assert.equal(await page.getByPlaceholder('一次性授权码').count(), 0)
  await shot('home')
  await click('新建实例')
  const checkCost = async (gpu, rate, time) => {
    const card = page.getByRole('radio').filter({ has: page.getByText(gpu, { exact: true }) })
    assert.deepEqual(await card.locator('.hwCost > span').allTextContents(), [rate + ' CU/h', time])
  }
  await wait('余额 123.45 CU')
  await checkCost('CPU', '0.07', '约 1763.6 小时')
  await checkCost('T4', '1.32', '约 93.5 小时')
  await checkCost('L4', '2.73', '约 45.2 小时')
  await checkCost('A100', '9.59', '约 12.9 小时')
  await checkCost('G4', '12.35', '约 10.0 小时')
  assert.equal(await version.inputValue(), 'latest')
  await version.selectOption('manual')
  await customVersion.fill('v0.4')
  assert(await buttons('确认启动 L4 实例').isDisabled())
  await customVersion.fill('v0.47.0')
  assert(await buttons('确认启动 L4 实例').isEnabled())
  const highMem = toggle('高内存')
  assert(await highMem.isDisabled())
  await click('CPU')
  assert.equal(await highMem.isChecked(), false)
  await highMem.click()
  await wait('确认启动 CPU 高内存实例')
  await checkCost('CPU', '0.24', '约 514.4 小时')
  await checkCost('T4', '2.17', '约 56.9 小时')
  await checkCost('A100', '13.10', '约 9.4 小时')
  await checkCost('L4', '2.73', '约 45.2 小时')
  await checkCost('G4', '12.35', '约 10.0 小时')
  await click('G4')
  assert(await highMem.isDisabled())
  assert.equal(await highMem.isChecked(), false)
  await wait('确认启动 G4 实例')
  await checkCost('T4', '1.32', '约 93.5 小时')
  assert.equal(await page.getByRole('combobox', { name: '选择应用' }).inputValue(), 'comfyui')
  await shot('create')
  await click('T4')
  await click('高内存')
  await wait('确认启动 T4 高内存实例')
  await checkCost('T4', '2.17', '约 56.9 小时')
  await highMem.click()
  await checkCost('T4', '1.32', '约 93.5 小时')
  const refreshBalance = async (balance) => {
    mockUsage(balance)
    await page.evaluate(() => window.studio.invoke({ type: 'refresh' }))
    await wait(typeof balance === 'number' ? `余额 ${balance.toFixed(2)} CU` : '余额暂不可用')
  }
  await refreshBalance(0.66)
  await checkCost('T4', '1.32', '约 30 分钟')
  await refreshBalance(0.01)
  await checkCost('L4', '2.73', '不足 1 分钟')
  await refreshBalance(0)
  await checkCost('CPU', '0.07', '可用 0 小时')
  await refreshBalance('unavailable')
  await checkCost('T4', '1.32', '时长未知')
  await refreshBalance(123.45)
  await checkCost('T4', '1.32', '约 93.5 小时')
  await click('取消')
  await click('下载管理')
  await wait('去工作台')
  await shot('queue')
  await click('新建下载')
  const picker = page.getByRole('combobox', { name: '下载实例' })
  assert(await picker.isDisabled())
  await page.getByRole('dialog').getByText('去工作台').click()
  await app.evaluate(() => {
    // Simulate SSH and the remote device API entirely inside the mock Electron process.
    const cp = process.getBuiltinModule('node:child_process')
    const { EventEmitter } = process.getBuiltinModule('node:events')
    const { PassThrough } = process.getBuiltinModule('node:stream')
    const spawn = cp.spawn
    cp.spawn = (bin, ...args) => {
      if (!['ssh-keygen', 'ssh'].includes(bin)) return spawn(bin, ...args)
      const child = new EventEmitter()
      for (const key of ['stdin', 'stdout', 'stderr']) child[key] = new PassThrough()
      if (bin === 'ssh-keygen') setImmediate(() => child.emit('close', 0))
      return child
    }
    const releases = globalThis.fetch
    globalThis.fetch = async (url) =>
      url.startsWith('https://api.github.com/')
        ? releases(url)
        : {
            ok: true,
            json: async () => ({
              queues: [],
              gpus: [{ name: 'Mock L4', memory: { total: 23034, free: 22000 } }],
              totalMemory: 51200,
              availableMemory: 48000,
              devices: [{ name: 'cuda:0 : Mock L4 : 0', vram_total: 24e9, vram_free: 22e9 }],
              system: { ram_total: 52e9, ram_free: 48e9 }
            })
          }
  })
  async function createInstance(label, useHighMem = false) {
    await click('新建实例')
    assert.equal(await version.inputValue(), 'latest')
    if (!useHighMem) await version.selectOption('v0.48.0')
    await page.getByLabel('实例名称（可选）').fill(label)
    assert.equal(await highMem.isChecked(), false)
    if (useHighMem) {
      await click('A100')
      await highMem.click()
      // Keep single-instance estimates even when another session is running.
      await checkCost('A100', '13.10', '约 9.4 小时')
      await shot('high-memory')
      await click('确认启动 A100 高内存实例')
    } else await click('确认启动 L4 实例')
  }
  await createInstance('主画布')
  await wait('挂载 Google Drive')
  await wait('已完成授权')
  await app.evaluate(({ dialog, BrowserWindow }) => {
    dialog.showMessageBox = async (_win, options) => {
      globalThis.closeQuestion = options.message
      return { response: 0, checkboxChecked: false }
    }
    BrowserWindow.getAllWindows()[0].close()
  })
  assert.equal(await app.evaluate(() => globalThis.closeQuestion), '停止实例并退出？')
  await click('已完成授权')
  await wait('运行中')
  await createInstance('测试画布', true)
  await click('已完成授权')
  await page.waitForFunction(async () => {
    const snapshot = await window.studio.state()
    const rows = Object.values(snapshot.instances)
    return (
      snapshot.usage?.active === 2 &&
      rows.length === 2 &&
      rows.every((row) => row.phase === 'ready' && row.stats)
    )
  })
  const rows = await page.evaluate(async () =>
    Object.values((await window.studio.state()).instances)
  )
  const [first, second] = rows
  assert.notEqual(first.id, second.id)
  assert.notEqual(first.port, second.port)
  assert.notEqual(first.session.output, second.session.output)
  assert.equal(first.label, '主画布')
  assert.equal(second.label, '测试画布')
  assert.equal(first.session.version, 'v0.48.0')
  assert.equal(second.session.version, 'v1.0.1')
  assert.equal(JSON.parse(readFileSync(join(root, 'settings.json'))).apps.comfyui.version, 'latest')
  assert.equal(first.session.highMem, false)
  assert.equal(second.session.highMem, true)
  assert.equal(JSON.parse(readFileSync(join(root, 'sessions.json'))).instances.length, 2)
  const instance = first.id
  const primary = page.locator('[data-instance="' + instance + '"]')
  const secondary = page.locator('[data-instance="' + second.id + '"]')
  await primary.waitFor()
  await secondary.waitFor()
  await secondary.getByText(/A100 · 高内存/).waitFor()
  await page.locator('.summary strong').filter({ hasText: '2个' }).waitFor()
  await shot('multiple')
  await page.getByLabel('搜索实例').fill('高内存')
  assert.equal(await primary.count(), 0)
  assert.equal(await secondary.count(), 1)
  await page.getByLabel('搜索实例').fill(String(second.port))
  assert.equal(await primary.count(), 0)
  await page.getByLabel('清除搜索').click()
  await page.getByLabel('筛选状态').selectOption('3')
  await wait('没有匹配的实例')
  await click('清除筛选')
  await primary.getByLabel('实例详情').click()
  await wait(first.session.output)
  await wait('ComfyUI v0.48.0')
  await shot('details')
  await click('查看日志')
  assert.equal(await page.getByLabel('筛选实例').inputValue(), instance)
  assert.equal(await page.locator('.logTag[title="' + second.id + '"]').count(), 0)
  assert((await page.locator('.logTag[title="' + instance + '"]').count()) > 0)
  await click('工作台')
  await primary.getByLabel('实例详情').click()
  await click('在此实例下载')
  assert.equal(await picker.inputValue(), instance)
  await click('取消')
  await click('下载管理')
  await click('新建下载')
  await page
    .locator('input[type=url]')
    .fill('https://huggingface.co/demo/repo/blob/main/split_files/loras/test.safetensors')
  await click('解析')
  await wait('加入下载队列')
  assert.equal(await page.locator('input[list=folders]').inputValue(), 'loras')
  assert(await page.getByRole('button', { name: '加入下载队列' }).isDisabled())
  assert.equal(await picker.locator('option').count(), 3)
  await picker.selectOption(instance)
  await wait('ColabStudio/comfyui/models/loras/test.safetensors')
  await shot('add')
  await page.locator('input[list=folders]').fill('loras/Anima')
  await page.getByPlaceholder('模型文件名及扩展名').fill('测试')
  await click('加入下载队列')
  await wait('已保存')
  await wait('任务按添加顺序执行，完成后保存在 Google Drive。')
  assert.equal(await page.evaluate(async () => (await window.studio.state()).cpu), undefined)
  assert.equal(readFileSync(join(tmp, 'stopped'), 'utf8'), canvas.name)
  await wait('测试.safetensors')
  await click('新建下载')
  await page.getByLabel('下载类型').selectOption('file')
  await picker.selectOption(second.id)
  await page.locator('input[type=url]').fill('https://example.org/config.json')
  await click('解析')
  await page.getByPlaceholder('留空保存到项目根目录').fill('datasets/demo')
  await wait('ColabStudio/datasets/demo/config.json')
  await shot('file')
  await click('加入下载队列')
  await wait('config.json')
  await page.waitForFunction(async () => {
    const { queue } = await window.studio.state()
    return queue.length === 2 && queue.every((item) => item.status === 'done')
  })
  const state = await page.evaluate(async () => window.studio.state())
  assert.equal(state.modelCount, 1)
  assert.equal(state.instances[instance].phase, 'ready')
  assert.equal(state.instances[instance].stats.diskFree, 97000000000)
  assert.deepEqual(
    state.queue.map((task) => task.instance),
    [instance, second.id]
  )
  await shot('completed')
  await click('设置')
  await shot('prefs')
  await click('深色')
  await click('保存更改')
  await wait('已保存')
  await click('工作台')
  await shot('dark')
  await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].setSize(900, 655))
  await shot('compact')
  await click('新建实例')
  await wait('余额 123.45 CU')
  await shot('create-compact')
  assert(
    await page
      .getByRole('radio')
      .evaluateAll((cards) => cards.every((card) => card.scrollWidth <= card.clientWidth + 1))
  )
  await click('取消')
  assert(
    await page.evaluate(() => {
      const elements = document.querySelectorAll('.instanceCard, .overviewHead, .scroll')
      return [...elements].every((el) => el.scrollWidth <= el.clientWidth + 1)
    })
  )
  await click('设置')
  assert.equal(await version.inputValue(), 'latest')
  await version.selectOption('manual')
  await customVersion.fill('v0.48.0')
  const versionRow = page.locator('.prefRow').filter({ has: version })
  await versionRow.scrollIntoViewIfNeeded()
  assert(await versionRow.evaluate((row) => row.scrollWidth <= row.clientWidth + 1))
  await shot('version-compact')
  const savedSettings = () => JSON.parse(readFileSync(join(root, 'settings.json'), 'utf8'))
  const beforeReset = savedSettings()
  const keyInput = page.locator('input[type=password]')
  await customVersion.fill('invalid')
  await keyInput.fill('unsaved-test-value')
  assert(await buttons('保存更改').isDisabled())
  await buttons('恢复默认设置').click()
  await wait('已载入默认值，尚未保存')
  assert.equal(await customVersion.count(), 0)
  assert.equal(await version.inputValue(), 'v0.49.0')
  assert.equal(await toggle('启用自定义节点').isChecked(), false)
  assert.equal(await toggle('自动打开浏览器').isChecked(), true)
  assert.equal(await page.getByLabel('AI Toolkit 本地端口').inputValue(), '8675')
  assert.equal(await page.getByPlaceholder('colab', { exact: true }).inputValue(), '')
  assert.equal(await keyInput.inputValue(), '')
  assert(await buttons('保存更改').isEnabled())
  assert.deepEqual(savedSettings(), beforeReset)
  await page.locator('.scroll').evaluate((el) => el.scrollTo(0, 0))
  await shot('reset-settings')
  await click('工作台')
  await click('新建下载')
  await picker.selectOption(second.id)
  await page.locator('input[type=url]').fill('https://example.org/stuck.safetensors')
  await click('解析')
  await click('加入下载队列')
  await wait('连接下载源')
  await page.getByTitle('取消任务').click()
  await wait('正在取消')
  assert(await page.getByTitle('取消任务').isDisabled())
  await click('工作台')
  assert(await secondary.getByLabel('重启 ComfyUI').isDisabled())
  await secondary.getByLabel('停止实例').click()
  await wait('强制停止实例？')
  await click('取消')
  assert.equal(readFileSync(join(tmp, 'stopped'), 'utf8'), canvas.name)
  await secondary.getByText('强制停止实例', { exact: true }).click()
  await page.getByRole('dialog').getByText(second.id, { exact: true }).waitFor()
  await page.getByText(/未同步的文件可能丢失/).waitFor()
  await shot('force-stop')
  await click('确认强制停止')
  await secondary.waitFor({ state: 'detached' })
  await wait('已取消')
  assert.equal(readFileSync(join(tmp, 'stopped'), 'utf8'), second.id)
  assert.equal(await primary.count(), 1)
  assert.equal(
    JSON.parse(readFileSync(join(root, 'sessions.json'))).instances[0].session.name,
    instance
  )
  assert.equal(
    await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    'rgb(24, 25, 29)'
  )
  const appPicker = page.getByRole('combobox', { name: '选择应用' })
  await click('新建实例')
  await appPicker.selectOption('aitoolkit')
  assert.equal(await version.count(), 0)
  await wait('LoRA 训练')
  await shot('toolkit-new')
  await appPicker.selectOption('comfyui')
  assert.equal(await version.inputValue(), 'latest')
  await appPicker.selectOption('aitoolkit')
  await click('确认启动 L4 实例')
  await click('已完成授权')
  const training = page.locator('[data-instance^="aitk-"]')
  await training.getByRole('button', { name: '打开', exact: true }).waitFor()
  assert.equal(await primary.count(), 1)
  await training.getByLabel('实例详情').click()
  await wait('AI Toolkit v0.14.8')
  await wait('ai-toolkit/output')
  const toolkit = await page.evaluate(async () =>
    Object.values((await window.studio.state()).instances).find((row) => row.appId === 'aitoolkit')
  )
  assert.equal(toolkit.session.version, 'v0.14.8')
  assert.equal(toolkit.port, 9867)
  await shot('toolkit-running')
  assert(
    await page
      .locator('.asideLive .truncate')
      .filter({ hasText: 'AI Toolkit' })
      .evaluate((el) => el.scrollWidth <= el.clientWidth + 1)
  )
  await click('新建实例')
  await appPicker.selectOption('aitoolkit')
  assert(await buttons('确认启动 L4 实例').isDisabled())
  await page.getByText(/此项目已有 AI Toolkit/).waitFor()
  await click('取消')
  await training.getByLabel('重启 AI Toolkit').click()
  await page.getByText(/请先在 AI Toolkit 中停止训练/).waitFor()
  await click('取消')
  await training.getByLabel('停止实例').click()
  await click('确认停止')
  await training.waitFor({ state: 'detached' })
  assert.equal(await primary.count(), 1)
  const refresh = page.getByTitle('刷新实例、用量和资源')
  await page.waitForFunction(async () => !(await window.studio.state()).refreshing)
  setExternal([
    '[训练笔记本] gpu-t4-abc123 | Hardware: T4 | Shape: High-RAM | Variant: GPU',
    '[?] tpu-web-def456 | Hardware: V6E1 | Shape: Standard | Variant: TPU'
  ])
  await refresh.click()
  const named = page.locator('[data-external="gpu-t4-abc123"]')
  const unknown = page.locator('[data-external="tpu-web-def456"]')
  await unknown.waitFor()
  assert.equal(await page.locator('.instanceCard').count(), 3)
  await page.getByLabel('筛选状态').selectOption({ label: '外部实例' })
  assert.equal(await primary.count(), 0)
  await named.getByLabel('实例详情').click()
  await named.locator('dd').filter({ hasText: 'gpu-t4-abc123' }).waitFor()
  await shot('external-compact')
  await page.getByLabel('搜索实例').fill('def456')
  assert.equal(await named.count(), 0)
  await unknown.getByLabel('停止外部实例').click()
  await wait('停止外部实例？')
  await click('取消')
  assert.equal(readFileSync(join(tmp, 'stopped'), 'utf8'), toolkit.id)
  await unknown.getByLabel('停止外部实例').click()
  await click('确认停止')
  await unknown.waitFor({ state: 'detached' })
  assert.equal(readFileSync(join(tmp, 'stopped'), 'utf8'), 'tpu-web-def456')
  await click('清除筛选')
  await primary.waitFor()
  await named.waitFor()
  assert.equal(JSON.parse(readFileSync(join(root, 'sessions.json'))).instances.length, 1)
  await shot('external')
  await click('运行日志')
  await wait('偏好设置已保存。')
  assert.equal(JSON.parse(readFileSync(join(root, 'settings.json'))).theme, 'dark')
  assert.equal(existsSync(join(root, 'models.json')), true)
  await click('设置')
  assert.equal(await version.inputValue(), 'latest')
  await buttons('恢复默认设置').click()
  // Retain the mock CLI while our test VM is running.
  await page.getByPlaceholder('colab', { exact: true }).fill(process.execPath)
  await click('保存更改')
  await wait('已保存')
  const restored = savedSettings()
  assert.equal(restored.theme, 'system')
  assert.equal(restored.autoOpen, true)
  assert.equal(restored.apps.comfyui.customNodes, false)
  assert.equal(restored.apps.comfyui.version, 'v0.49.0')
  assert.equal(restored.apps.aitoolkit.port, 8675)
  assert.equal(
    (await page.evaluate(async () => (await window.studio.state()).instances))[instance].phase,
    'ready'
  )
  assert.deepEqual(errors, [])
  console.log(
    'Electron UI checks passed: ComfyUI, AI Toolkit, per-project limits, version selection, multiple instances, independent ports, filters, logs, restart recovery, auth, downloads, targeted stop, compact and dark layouts.'
  )
} finally {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 })
  })
  await app.close()
}
