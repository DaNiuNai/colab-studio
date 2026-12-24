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
mock(
  'usage',
  `const profile = process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME
if (profile !== ${JSON.stringify(home)}) {
  console.log('Enter the authorization code: ')
  process.exit(1)
}
console.log('Current balance: 123.45 compute units\\nUsage rate: 0.00/hr\\nActive assignments: 0')`
)
mock('new', `console.log('Created mock runtime')`)
mock(
  'drivemount',
  `process.stdout.write("Press Enter after you have granted access... ");process.stdin.once("data",()=>process.exit(0))`
)
mock('stop', `require('fs').writeFileSync('stopped',process.argv[3])`)
mock('upload', `require('fs').readFileSync(process.argv[4])`)
mock(
  'exec',
  `
const read=require('fs').readFileSync(0,"utf-8");
if(read.includes('STUDIO_READY')){
 const opt=JSON.parse(JSON.parse(read.split('\\n')[1].slice('studio_options=json.loads('.length,-1)))
 require('fs').writeFileSync('restart.json',JSON.stringify(opt))
 setTimeout(()=>{ console.error("mock restart failure"); process.exitCode=1 }, 500)
}
if(read.includes('STUDIO_INDEXED'))console.log('STUDIO_INDEXED')
if(read.includes('STUDIO_RESULT')){
 const opt=JSON.parse(JSON.parse(read.split('\\n')[1].slice('studio_options=json.loads('.length,-1)))
 console.log('STUDIO_PROGRESS 350 500');
 setTimeout(()=>console.log("STUDIO_RESULT "+JSON.stringify({size:500,sha256:"abc",name:opt.name,path:opt.folder+'/'+opt.name,date:'now',source:'mock'})),500)
}
`
)
writeFileSync(
  join(root, 'settings.json'),
  JSON.stringify({ cli: process.execPath, theme: 'light' })
)
const canvas = {
  name: 'comfy-0123456789abcdef',
  gpu: 'L4',
  since: Date.now(),
  folder: 'Comfy-Colab',
  mounted: true
}
writeFileSync(join(root, 'sessions.json'), JSON.stringify({ canvas }))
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
  await wait('重启 ComfyUI')
  await click('设置')
  const toggle = (name) => page.getByRole('switch', { name })
  assert.equal(await toggle('启用自定义节点').isChecked(), false)
  assert.equal(await toggle('启用 ComfyUI Manager').count(), 0)
  await toggle('启用自定义节点').click()
  for (const name of ['启用 ComfyUI Manager', '自动恢复扩展依赖', '禁用付费 API 节点'])
    assert.equal(await toggle(name).isChecked(), true)
  await shot('nodes')
  await click('保存更改')
  await wait('已保存')
  await click('工作台')
  await click('重启 ComfyUI')
  await wait('重启 ComfyUI？')
  await shot('restart')
  await click('确认重启')
  await wait('重启中')
  await wait('连接中断')
  assert.equal(JSON.parse(readFileSync(join(root, 'sessions.json'))).canvas.name, canvas.name)
  const restart = JSON.parse(readFileSync(join(tmp, 'restart.json')))
  assert(restart.restart && restart.manager && restart.custom_nodes && restart.restore_deps)
  await click('停止实例')
  await click('确认停止')
  await wait('启动 ComfyUI')
  assert.equal(await page.evaluate(async () => (await window.studio.state()).home), root)
  await wait('已连接')
  await page.getByTitle('刷新用量').click()
  await page.waitForFunction(async () => !(await window.studio.state()).refreshing)
  assert.equal(await page.getByPlaceholder('一次性授权码').count(), 0)
  await shot('home')
  await click('G4')
  await click('启动 ComfyUI')
  await wait('启动 G4 实例')
  await click('取消')
  await click('下载管理')
  await shot('queue')
  await click('新建下载')
  await page
    .locator('input[type=url]')
    .fill('https://huggingface.co/demo/repo/blob/main/split_files/loras/test.safetensors')
  await click('解析')
  await wait('加入下载队列')
  assert.equal(await page.locator('input[list=folders]').inputValue(), 'loras')
  await shot('add')
  await page.locator('input[list=folders]').fill('loras/Anima')
  await page.getByPlaceholder('模型文件名及扩展名').fill('测试')
  await click('加入下载队列')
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
  await wait('已保存')
  await wait('任务按添加顺序执行，完成后保存在 Google Drive。')
  assert.equal(await page.evaluate(async () => (await window.studio.state()).cpu), undefined)
  assert.match(readFileSync(join(tmp, 'stopped'), 'utf8'), /^comfy-dl-/)
  await wait('测试.safetensors')
  await shot('completed')
  await click('设置')
  await shot('prefs')
  await click('深色')
  await click('保存更改')
  await wait('已保存')
  await click('工作台')
  await shot('dark')
  assert.equal(
    await page.evaluate(() => getComputedStyle(document.body).backgroundColor),
    'rgb(24, 25, 29)'
  )
  await click('运行日志')
  await wait('偏好设置已保存。')
  assert.equal(JSON.parse(readFileSync(join(root, 'settings.json'))).theme, 'dark')
  assert.equal(existsSync(join(root, 'models.json')), true)
  assert.deepEqual(errors, [])
  console.log(
    'Electron UI checks passed: node settings, restart recovery, navigation, preview, auth, queue, cleanup, theme, isolated storage.'
  )
} finally {
  await app.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 1 })
  })
  await app.close()
}
