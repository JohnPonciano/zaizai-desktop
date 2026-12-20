import { contextBridge, ipcRenderer } from 'electron'

// Página local de pareamento fala com o processo principal só por estas chamadas.
contextBridge.exposeInMainWorld('zaiDesk', {
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  savePairing: (serverUrl: string, token: string) =>
    ipcRenderer.invoke('desktop:save-pairing', serverUrl, token),
  startLogin: () => ipcRenderer.invoke('desktop:start-login'),
  cancelLogin: () => ipcRenderer.invoke('desktop:cancel-login'),
  openWeb: () => ipcRenderer.invoke('desktop:open-web'),
  setPaused: (value: boolean) => ipcRenderer.invoke('desktop:set-paused', value),
  setAutostart: (value: boolean) => ipcRenderer.invoke('desktop:set-autostart', value),
  openWorkspace: (path: string) => ipcRenderer.invoke('desktop:open-workspace', path),
  installUpdate: () => ipcRenderer.invoke('desktop:install-update'),
  unpair: () => ipcRenderer.invoke('desktop:unpair'),
  logout: () => ipcRenderer.invoke('desktop:logout'),
  pickWorkspace: (location?: string) => ipcRenderer.invoke('desktop:pick-workspace', location),
  checkAccess: () => ipcRenderer.invoke('desktop:check-access'),
  completeSetup: (value: { browserAccepted: boolean }) => ipcRenderer.invoke('desktop:complete-setup', value),
  cloudOnly: () => ipcRenderer.invoke('desktop:cloud-only'),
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
