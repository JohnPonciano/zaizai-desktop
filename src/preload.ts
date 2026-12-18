import { contextBridge, ipcRenderer } from 'electron'

// Página local de pareamento fala com o processo principal só por estas chamadas.
contextBridge.exposeInMainWorld('zaiDesk', {
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  savePairing: (serverUrl: string, token: string) =>
    ipcRenderer.invoke('desktop:save-pairing', serverUrl, token),
  openWeb: () => ipcRenderer.invoke('desktop:open-web'),
  unpair: () => ipcRenderer.invoke('desktop:unpair'),
  pickWorkspace: () => ipcRenderer.invoke('desktop:pick-workspace'),
  removeWorkspace: (path: string) => ipcRenderer.invoke('desktop:remove-workspace', path),
  saveComputerSettings: (value: {
    allowShell: boolean
    allowScreen: boolean
    allowClipboardRead: boolean
  }) => ipcRenderer.invoke('desktop:save-computer-settings', value),
})
