import { contextBridge, ipcRenderer } from 'electron'
import type { Bridge, State } from '../shared/types'
const api: Bridge = {
  state: () => ipcRenderer.invoke('studio:state'),
  invoke: (action) => ipcRenderer.invoke('studio:action', action),
  comfyVersions: () => ipcRenderer.invoke('studio:comfyVersions'),
  parse: (url) => ipcRenderer.invoke('studio:parse', url),
  watch: (fn) => {
    const listener = (_: Electron.IpcRendererEvent, state: State): void => fn(state)
    ipcRenderer.on('studio:state', listener)
    return () => ipcRenderer.removeListener('studio:state', listener)
  },
  platform: process.platform
}
contextBridge.exposeInMainWorld('studio', api)
