import { contextBridge, ipcRenderer } from 'electron'

// Página local de pareamento fala com o processo principal só por estas chamadas.
contextBridge.exposeInMainWorld('zaiDesk', {
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  savePairing: (serverUrl: string, token: string) =>
    ipcRenderer.invoke('desktop:save-pairing', serverUrl, token),
  startLogin: () => ipcRenderer.invoke('desktop:start-login'),
  cancelLogin: () => ipcRenderer.invoke('desktop:cancel-login'),
  openWeb: () => ipcRenderer.invoke('desktop:open-web'),
  unpair: () => ipcRenderer.invoke('desktop:unpair'),
  logout: () => ipcRenderer.invoke('desktop:logout'),
  pickWorkspace: () => ipcRenderer.invoke('desktop:pick-workspace'),
  removeWorkspace: (path: string) => ipcRenderer.invoke('desktop:remove-workspace', path),
  saveComputerSettings: (value: {
    allowShell: boolean
    allowScreen: boolean
    allowClipboardRead: boolean
  }) => ipcRenderer.invoke('desktop:save-computer-settings', value),
  quickSend: (text: string) => ipcRenderer.invoke('quick:send', text),
  quickClose: () => ipcRenderer.invoke('quick:close'),
  stopActiveBot: () => ipcRenderer.invoke('activity:stop'),
  onActivity: (callback: (payload: { names: string[] }) => void) => {
    const handler = (_event: unknown, payload: { names: string[] }) => callback(payload)
    ipcRenderer.on('activity:update', handler)
    return () => ipcRenderer.removeListener('activity:update', handler)
  },
})
