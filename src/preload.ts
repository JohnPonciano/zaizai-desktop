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
})
