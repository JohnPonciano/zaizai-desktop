import { hostname } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, Menu, Tray, clipboard, desktopCapturer, dialog, ipcMain, nativeImage, shell } from 'electron'
import { DesktopAgent } from './agent'
import { DeviceLogin } from './deviceLogin'
import { ComputerTools } from './computer'
import { findBrowser } from './findBrowser'
import { defaultSettings, loadSettings, saveSettings } from './settings'
import type { Settings } from './settings'
import { DesktopConnection } from './wsClient'
import type { ConnectionStatus } from './wsClient'

let window: BrowserWindow | null = null
let tray: Tray | null = null
let settings: Settings = defaultSettings()
let connection: DesktopConnection | null = null
let deviceLogin: DeviceLogin | null = null
let agent: DesktopAgent | null = null
let quitting = false
let status: ConnectionStatus = 'disconnected'

function iconPath(): string {
  return join(__dirname, '..', 'build', 'icon.png')
}

function loadWeb(): void {
  if (!window) return
  void window.loadURL(settings.serverUrl)
}

function showPairing(): void {
  if (!window) return
  void window.loadFile(join(__dirname, '..', 'renderer', 'pairing.html'))
}

function appState(): Dict {
  return {
    serverUrl: settings.serverUrl,
    paired: Boolean(settings.token),
    status,
    browser: findBrowser()?.name ?? null,
    version: app.getVersion(),
    workspaces: settings.workspaces,
    allowShell: settings.allowShell,
    allowScreen: settings.allowScreen,
    allowClipboardRead: settings.allowClipboardRead,
    deviceLogin: deviceLogin?.state() ?? { waiting: false, userCode: '', error: null },
  }
}

function platformLabel(): string {
  if (process.platform === 'win32') return 'Windows'
  if (process.platform === 'darwin') return 'macOS'
  return 'Linux'
}

type Dict = Record<string, unknown>

function refreshTray(): void {
  if (!tray) return
  const state = appState()
  const label = state.paired
    ? `ZaiZai — ${state.status === 'connected' ? 'conectado' : 'desconectado'}`
    : 'ZaiZai — não pareado'
  tray.setToolTip(label)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Abrir o ZaiZai', click: () => { window?.show(); window?.focus(); loadWeb() } },
    { label: 'Parear este computador…', click: () => { window?.show(); showPairing() } },
    { type: 'separator' },
    { label: label, enabled: false },
    { type: 'separator' },
    { label: 'Sair', click: () => { quitting = true; app.quit() } },
  ]))
}

function createWindow(): void {
  window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 900,
    minHeight: 600,
    title: 'ZaiZai',
    icon: nativeImage.createFromPath(iconPath()),
    backgroundColor: '#101012',
    autoHideMenuBar: false,
    webPreferences: {
      preload: join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  })
  window.on('close', event => {
    if (!quitting && tray) {
      event.preventDefault()
      window?.hide()
    }
  })
  window.on('closed', () => { window = null })
  if (settings.token) loadWeb()
  else showPairing()
}

function createTray(): void {
  const icon = nativeImage.createFromPath(iconPath())
  if (icon.isEmpty()) return
  tray = new Tray(icon.resize({ width: 20, height: 20 }))
  tray.on('click', () => {
    if (!window) createWindow()
    window?.show()
    window?.focus()
  })
  refreshTray()
}

function registerIpc(): void {
  ipcMain.handle('desktop:get-state', () => appState())
  ipcMain.handle('desktop:save-pairing', (_event, serverUrl: unknown, token: unknown) => {
    const url = String(serverUrl || '').trim().replace(/\/$/, '')
    const code = String(token || '').trim()
    if (!/^https?:\/\//.test(url)) throw new Error('Informe um endereço válido do servidor (https://…).')
    if (!code) throw new Error('Cole o código de pareamento gerado no ZaiZai.')
    settings = { ...settings, serverUrl: url, token: code }
    saveSettings(app.getPath('userData'), settings)
    connection?.restart()
    refreshTray()
    loadWeb()
    return appState()
  })
  ipcMain.handle('desktop:open-web', () => {
    loadWeb()
    return appState()
  })
  ipcMain.handle('desktop:start-login', async () => {
    if (deviceLogin) {
      await deviceLogin.start(
        `${hostname()} (${platformLabel()})`, platformLabel(), app.getVersion())
    }
    return appState()
  })
  ipcMain.handle('desktop:cancel-login', () => {
    settings = { ...settings, deviceCode: '', deviceUserCode: '' }
    saveSettings(app.getPath('userData'), settings)
    deviceLogin?.cancel()
    return appState()
  })
  ipcMain.handle('desktop:unpair', () => {
    deviceLogin?.cancel()
    settings = { ...settings, token: '', deviceCode: '', deviceUserCode: '' }
    saveSettings(app.getPath('userData'), settings)
    connection?.stop()
    refreshTray()
    showPairing()
    return appState()
  })
  ipcMain.handle('desktop:pick-workspace', async () => {
    const picked = await dialog.showOpenDialog(window!, { properties: ['openDirectory', 'createDirectory'] })
    if (!picked.canceled && picked.filePaths[0]) {
      const folder = picked.filePaths[0]
      if (!settings.workspaces.includes(folder)) {
        settings = { ...settings, workspaces: [...settings.workspaces, folder] }
        saveSettings(app.getPath('userData'), settings)
        connection?.restart()
      }
    }
    return appState()
  })
  ipcMain.handle('desktop:remove-workspace', (_event, path: unknown) => {
    settings = { ...settings, workspaces: settings.workspaces.filter(item => item !== String(path || '')) }
    saveSettings(app.getPath('userData'), settings)
    connection?.restart()
    return appState()
  })
  ipcMain.handle('desktop:save-computer-settings', (_event, value: unknown) => {
    const next = (value && typeof value === 'object' ? value : {}) as Dict
    settings = {
      ...settings,
      allowShell: next.allowShell === true,
      allowScreen: next.allowScreen === true,
      allowClipboardRead: next.allowClipboardRead === true,
    }
    saveSettings(app.getPath('userData'), settings)
    connection?.restart()
    return appState()
  })
}

function appMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: 'Arquivo',
      submenu: [
        { label: 'Recarregar', accelerator: 'CmdOrCtrl+R', click: () => window?.reload() },
        { label: 'Parear este computador…', click: showPairing },
        { type: 'separator' },
        { label: 'Sair', accelerator: 'CmdOrCtrl+Q', click: () => { quitting = true; app.quit() } },
      ],
    },
    {
      label: 'Ver',
      submenu: [
        { label: 'Tela cheia', accelerator: 'F11', click: () => window?.setFullScreen(!window.isFullScreen()) },
        { label: 'Recarregar a transmissão do navegador', click: () => window?.reload() },
      ],
    },
  ])
}

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  app.on('second-instance', () => {
    if (!window) createWindow()
    window?.show()
    window?.focus()
  })

  app.whenReady().then(() => {
    settings = loadSettings(app.getPath('userData'))
    agent = new DesktopAgent(
      join(app.getPath('userData'), 'browser-profiles'),
      (botId, message) => connection?.publish(botId, message))
    const computer = new ComputerTools(
      () => settings,
      { clipboard, shell, desktopCapturer })
    connection = new DesktopConnection(
      () => settings,
      agent,
      computer,
      app.getVersion(),
      next => {
        status = next
        refreshTray()
      })
    deviceLogin = new DeviceLogin(
      () => settings.serverUrl,
      (deviceCode, deviceUserCode) => {
        settings = { ...settings, deviceCode, deviceUserCode }
        saveSettings(app.getPath('userData'), settings)
      },
      {
        openExternal: url => shell.openExternal(url),
        onAuthorized: token => {
          settings = { ...settings, token, deviceCode: '', deviceUserCode: '' }
          saveSettings(app.getPath('userData'), settings)
          connection?.restart()
          refreshTray()
          loadWeb()
        },
        onChanged: () => refreshTray(),
      })
    Menu.setApplicationMenu(appMenu())
    registerIpc()
    createWindow()
    createTray()
    if (settings.token) connection.start()
    else if (settings.deviceCode) deviceLogin.resume(settings.deviceCode, settings.deviceUserCode)
  })

  app.on('before-quit', () => {
    quitting = true
    deviceLogin?.cancel()
    connection?.stop()
    if (agent) void agent.closeAll()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    window?.show()
  })
}
