import { app, BrowserWindow, dialog, ipcMain, shell, Menu, nativeTheme } from 'electron'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { mkdirSync } from 'node:fs'
import { Store } from './storage'
import { Studio } from './studio'
import { listComfyVersions } from './comfyVersions'
import { Vault } from './vault'
import { scrub, message } from './cli'
import type { Action } from '../shared/types'

const root = join(homedir(), '.colab')
const store = new Store(root)
for (const [what, dir] of Object.entries({
  appData: 'app-data',
  userData: 'electron',
  sessionData: 'chromium',
  temp: 'tmp',
  crashDumps: 'crashes',
  cache: 'cache'
})) {
  const path = join(root, dir)
  mkdirSync(path, { recursive: true, mode: 0o700 })
  app.setPath(what, path)
}
app.setAppLogsPath(join(root, 'logs'))
for (const name of ['TMP', 'TEMP', 'TMPDIR']) process.env[name] = store.temp
delete process.env.CIVITAI_API_KEY
app.commandLine.appendSwitch('disk-cache-dir', join(root, 'cache'))
app.setName('Colab Studio')
let win: BrowserWindow | undefined, studio: Studio
let exiting = false,
  confirmed = false,
  queued = false
function publish(): void {
  if (queued) return
  queued = true
  setTimeout(() => {
    queued = false
    if (win && !win.isDestroyed()) win.webContents.send('studio:state', studio.state)
  }, 65)
}
const show = (): void => {
  if (win) {
    win.restore()
    win.show()
    win.focus()
  }
}
const open = (url: string): void => {
  const u = new URL(url)
  if (
    !(
      u.protocol === 'https:' &&
      ['accounts.google.com', 'colab.research.google.com'].includes(u.hostname)
    ) &&
    !(
      u.protocol === 'http:' &&
      u.hostname === '127.0.0.1' &&
      Object.values(studio.state.instances).some(
        (app) => app.phase === 'ready' && app.port === Number(u.port)
      )
    )
  )
    return
  void shell
    .openExternal(url)
    .catch(() => dialog.showErrorBox('无法打开默认浏览器', '请检查系统默认浏览器设置。'))
}
async function close(): Promise<void> {
  if (exiting || !win) return
  exiting = true
  try {
    if (studio.busy) {
      const answer = await dialog.showMessageBox(win, {
        type: 'warning',
        title: '退出 Colab Studio',
        message: '停止实例并退出？',
        detail:
          '所有运行中的应用和下载都会中断。请先保存工作。Colab Studio 将同步云盘并释放自己创建的所有实例。',
        buttons: ['取消', '停止并退出'],
        defaultId: 0,
        cancelId: 0
      })
      if (answer.response !== 1) return
    }
    if (!(await studio.shutdown())) {
      const result = await dialog.showMessageBox(win, {
        type: 'error',
        message: '仍有实例未确认释放，可能继续计费',
        detail: '建议返回工作台重试。强制退出会保留实例记录，供下次恢复。',
        buttons: ['返回工作台', '仍然退出'],
        defaultId: 0,
        cancelId: 0
      })
      if (result.response !== 1) return
    }
    confirmed = true
    app.quit()
  } catch (e) {
    dialog.showErrorBox('无法安全退出', message(e))
  } finally {
    exiting = false
  }
}
async function bootstrap(): Promise<void> {
  store.clearTemp()
  studio = new Studio(
    store,
    new Vault(store),
    join(app.isPackaged ? process.resourcesPath : app.getAppPath(), 'cloud'),
    {
      notify: publish,
      open,
      folder: () => {
        void shell.openPath(root)
      }
    }
  )
  nativeTheme.themeSource = studio.state.settings.theme
  const main = (win = new BrowserWindow({
    width: 1150,
    height: 795,
    minWidth: 900,
    minHeight: 655,
    show: false,
    title: 'Colab Studio',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131417' : '#ffffff',
    autoHideMenuBar: true,
    ...(process.platform === 'darwin'
      ? { titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 19, y: 19 } }
      : {}),
    icon: join(
      app.isPackaged ? process.resourcesPath : join(app.getAppPath(), 'resources'),
      'icon.png'
    ),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      devTools: !app.isPackaged
    }
  }))
  main.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  main.webContents.on('will-navigate', (e) => e.preventDefault())
  main.webContents.session.setPermissionRequestHandler((_wc, _p, done) => done(false))
  main.on('close', (e) => {
    if (!confirmed) {
      e.preventDefault()
      void close()
    }
  })
  const methods = {
    state: () => studio.state,
    comfyVersions: listComfyVersions,
    parse: (url: string) => {
      if (typeof url !== 'string' || url.length > 4096) throw Error('无效链接。')
      return studio.models.parse(url)
    },
    action: async (a: Action) => {
      await studio.action(a)
      nativeTheme.themeSource = studio.state.settings.theme
      publish()
    }
  }
  for (const [key, fn] of Object.entries(methods)) {
    ipcMain.handle('studio:' + key, async (event, input) => {
      if (event.sender !== main.webContents || event.senderFrame !== main.webContents.mainFrame)
        throw Error('请求来源无效。')
      try {
        return await fn(input)
      } catch (e) {
        throw Error(scrub(message(e)), { cause: e })
      }
    })
  }
  if (process.platform === 'darwin')
    Menu.setApplicationMenu(
      Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }])
    )
  else Menu.setApplicationMenu(null)
  main.once('ready-to-show', () => main.show())
  if (!app.isPackaged && process.env.ELECTRON_RENDERER_URL)
    await main.loadURL(process.env.ELECTRON_RENDERER_URL)
  else await main.loadFile(join(__dirname, '../renderer/index.html'))
  void studio.refresh()
  setInterval(() => {
    if (!studio.state.closing && !studio.state.auth && studio.state.usage) void studio.refresh()
  }, 90000).unref()
  setInterval(() => {
    if (!studio.state.closing) void studio.poll()
  }, 6000).unref()
}
if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', show)
  app.on('activate', show)
  app.on('before-quit', (e) => {
    if (!confirmed && win) {
      e.preventDefault()
      void close()
    }
  })
  app
    .whenReady()
    .then(bootstrap)
    .catch((e) => {
      dialog.showErrorBox('Colab Studio 启动失败', scrub(message(e)))
      app.exit(1)
    })
}
