import { hostname } from 'node:os'
import { join } from 'node:path'
import { app, BrowserWindow, Menu, Notification, Tray, clipboard, desktopCapturer, dialog, globalShortcut, ipcMain, nativeImage, safeStorage, screen, shell } from 'electron'
import { autoUpdater } from 'electron-updater'

// Atualização só instala pelo clique explícito em "Reiniciar para atualizar" —
// sair do app nunca instala nada por baixo dos panos.
autoUpdater.autoInstallOnAppQuit = false
import { DesktopAgent } from './agent'
import { DeviceLogin } from './deviceLogin'
import { ComputerTools } from './computer'
import { findBrowser } from './findBrowser'
import { defaultSettings, loadSettings, saveSettings } from './settings'
import type { Settings, TokenCipher } from './settings'
import { DesktopConnection } from './wsClient'
import type { ConnectionStatus } from './wsClient'
import { computerAuthorized, isConfiguredWorkspace, isLocalAccessPage, setupReviewed, SETUP_VERSION } from './setup'
import type { IpcMainInvokeEvent } from 'electron'

let window: BrowserWindow | null = null
let quickWindow: BrowserWindow | null = null
let activityWindow: BrowserWindow | null = null
const activeBots = new Map<string, string>()
let activeSignature = ''
let tray: Tray | null = null
let settings: Settings = defaultSettings()
let connection: DesktopConnection | null = null
let deviceLogin: DeviceLogin | null = null
let agent: DesktopAgent | null = null
let quitting = false
let updateReady = false
let status: ConnectionStatus = 'disconnected'
let cipher: TokenCipher | null = null
let computer: ComputerTools | null = null

function requireLocalAccessPage(event: IpcMainInvokeEvent): void {
  if (!window || event.sender !== window.webContents
    || event.senderFrame !== window.webContents.mainFrame
    || !isLocalAccessPage(event.senderFrame.url, join(__dirname, '..', 'renderer'))) {
    throw new Error('Altere os acessos somente na tela local deste computador.')
  }
}

function syncComputerConnection(): void {
  const allowed = computerAuthorized(settings)
  agent?.setPaused(settings.paused || !allowed)
  if (allowed) connection?.restart()
  else connection?.stop()
  refreshTray()
}

function persist(): void {
  saveSettings(app.getPath('userData'), settings, cipher)
}

function iconPath(): string {
  return join(__dirname, '..', 'build', 'icon.png')
}

function loadWeb(): void {
  if (!window) return
  void window.loadURL(settings.serverUrl)
}

const WEB_SESSION_COOKIE = 'dot_session'

/** Janela logada sem segunda tela de login: tem cookie válido, usa; senão troca um código único do app. */
async function loadWebWithSession(): Promise<void> {
  if (!window) return
  if (!setupReviewed(settings)) {
    showPairing()
    return
  }
  if (!settings.token) {
    loadWeb()
    return
  }
  try {
    // Escopo por servidor: cookie de outro servidor (trocado no pareamento)
    // não conta — só o do endereço configurado pula a troca de código.
    const cookies = await window.webContents.session.cookies.get({
      name: WEB_SESSION_COOKIE, url: settings.serverUrl,
    })
    const valid = cookies.some(cookie => !cookie.expirationDate || cookie.expirationDate * 1000 > Date.now())
    if (valid) {
      loadWeb()
      return
    }
    const response = await fetch(`${settings.serverUrl}/api/desktop/session-code`, {
      method: 'POST',
      headers: { 'X-Dot-Request': '1', 'X-Desktop-Token': settings.token },
    })
    if (!response.ok) throw new Error('sem código')
    const body = await response.json() as { code?: string }
    if (!body.code) throw new Error('sem código')
    await window.loadURL(`${settings.serverUrl}/api/desktop/session?code=${encodeURIComponent(body.code)}`)
  } catch {
    loadWeb()
  }
}

async function logout(): Promise<Dict> {
  deviceLogin?.cancel()
  connection?.stop()
  // Limpeza local primeiro e sem esperar a rede: sair tem que sair mesmo se o
  // servidor estiver lento ou fora do ar. A revogação roda em segundo plano,
  // com timeout curto, usando o token capturado antes de limpar.
  const token = settings.token
  const serverUrl = settings.serverUrl
  settings = { ...settings, token: '', storedTokenEnc: '', deviceCode: '', deviceUserCode: '',
    setupVersion: 0, computerAccessGranted: false }
  agent?.setPaused(true)
  persist()
  if (window) {
    await window.webContents.session.clearStorageData().catch(() => undefined)
  }
  refreshTray()
  showPairing()
  if (token) {
    void (async () => {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 5000)
      try {
        await fetch(`${serverUrl}/api/desktop/me`, {
          method: 'DELETE',
          signal: controller.signal,
          headers: { 'X-Dot-Request': '1', 'X-Desktop-Token': token },
        })
      } catch { /* revogação não chegou: o token local já foi apagado */ } finally {
        clearTimeout(timer)
      }
    })()
  }
  return appState()
}

function showPairing(announce = true): void {
  if (!window) return
  if (announce) window.show()
  void window.loadFile(join(__dirname, '..', 'renderer', 'onboarding.html'))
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
    serverMessage: connection?.lastCloseReason ?? '',
    updateReady,
    paused: settings.paused,
    setupReviewed: setupReviewed(settings),
    computerAccessGranted: computerAuthorized(settings),
    platform: platformLabel(),
    machineName: hostname(),
    autoStart: settings.autoStart,
  }
}

function trackActivity(botId: string, message: Dict): void {
  if (message.type !== 'state') return
  const agentState = message.agent as { name?: string; stopped?: boolean } | null
  if (agentState && !agentState.stopped && agentState.name) {
    activeBots.set(botId, String(agentState.name))
  } else {
    activeBots.delete(botId)
  }
  const signature = [...activeBots.entries()].map(([id, name]) => `${id}:${name}`).join(',')
  if (signature !== activeSignature) {
    activeSignature = signature
    refreshTray()
    updateActivityWindow()
  }
}

function updateActivityWindow(): void {
  const names = [...activeBots.values()]
  if (!names.length) {
    activityWindow?.hide()
    return
  }
  if (!activityWindow) {
    activityWindow = new BrowserWindow({
      width: 340, height: 64, frame: false, transparent: true, alwaysOnTop: true,
      skipTaskbar: true, resizable: false, show: false,
      webPreferences: {
        preload: join(__dirname, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    })
    activityWindow.on('closed', () => { activityWindow = null })
    // O primeiro update pode chegar antes do listener do renderer existir;
    // reenvia o estado atual quando a página termina de carregar.
    activityWindow.webContents.once('did-finish-load', () => {
      const current = [...activeBots.values()]
      if (current.length) activityWindow?.webContents.send('activity:update', { names: current })
    })
    void activityWindow.loadFile(join(__dirname, '..', 'renderer', 'activity.html'))
  }
  const { workArea } = screen.getPrimaryDisplay()
  activityWindow.setPosition(workArea.x + workArea.width - 356, workArea.y + workArea.height - 80)
  activityWindow.showInactive()
  activityWindow.webContents.send('activity:update', { names })
}

function showNotification(payload: { title: string; body: string; url: string }): void {
  if (window && window.isVisible() && window.isFocused()) return
  const notification = new Notification({ title: payload.title || 'ZaiZai', body: payload.body })
  notification.on('click', () => {
    window?.show()
    window?.focus()
    const path = payload.url.startsWith('/') ? payload.url : '/'
    if (window) void window.loadURL(settings.serverUrl + path)
  })
  notification.show()
}

function toggleQuickWindow(): void {
  if (!quickWindow) {
    quickWindow = new BrowserWindow({
      width: 480, height: 190, frame: false, alwaysOnTop: true, center: true,
      skipTaskbar: true, resizable: false, show: false,
      webPreferences: {
        preload: join(__dirname, 'preload.js'),
        contextIsolation: true, nodeIntegration: false, sandbox: true,
      },
    })
    quickWindow.on('closed', () => { quickWindow = null })
    quickWindow.on('blur', () => quickWindow?.hide())
    void quickWindow.loadFile(join(__dirname, '..', 'renderer', 'quick.html'))
  }
  if (quickWindow.isVisible()) quickWindow.hide()
  else {
    quickWindow.show()
    quickWindow.focus()
  }
}

function applyAutostart(): void {
  if (!app.isPackaged) return
  try {
    app.setLoginItemSettings({ openAtLogin: settings.autoStart, args: ['--hidden'] })
  } catch { /* plataforma sem suporte (Linux usa autostart do ambiente) */ }
}

function checkForUpdates(): void {
  if (!app.isPackaged) return
  autoUpdater.autoDownload = true
  autoUpdater.allowPrerelease = false
  void autoUpdater.checkForUpdates().catch(() => undefined)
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
  const activeNames = [...activeBots.values()]
  const label = state.paired
    ? `ZaiZai — ${!state.computerAccessGranted ? 'somente nuvem' : state.paused ? 'pausado' : state.status === 'connected' ? 'conectado' : 'desconectado'}` +
      (activeNames.length ? ` · ${activeNames[0]} usando o PC` : '')
    : 'ZaiZai — não pareado'
  tray.setToolTip(label)
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: 'Painel deste computador', click: () => { window?.show(); window?.focus(); showPairing() } },
    { label: 'Abrir o ZaiZai', click: () => { window?.show(); window?.focus(); void loadWebWithSession() } },
    { label: 'Acessos deste computador…', click: () => { window?.show(); showPairing() } },
    {
      label: updateReady ? 'Reiniciar para atualizar' : 'Procurar atualizações',
      click: () => {
        if (updateReady) autoUpdater.quitAndInstall()
        else checkForUpdates()
      },
    },
    {
      label: 'Iniciar com o sistema',
      type: 'checkbox',
      checked: settings.autoStart,
      click: item => {
        settings = { ...settings, autoStart: item.checked }
        persist()
        applyAutostart()
      },
    },
    {
      label: 'Pausar computador',
      enabled: computerAuthorized(settings),
      type: 'checkbox',
      checked: settings.paused,
      click: item => {
        settings = { ...settings, paused: item.checked }
        syncComputerConnection()
        persist()
      },
    },
    { label: 'Sair da conta', enabled: Boolean(state.paired), click: () => { void logout() } },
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
  const hiddenStart = process.argv.includes('--hidden')
  if (hiddenStart) window.hide()
  // A janela principal é o painel local deste computador; a web abre pelo
  // botão "Abrir o ZaiZai" do painel, da bandeja ou do menu — não é um PWA.
  // No início automático (--hidden) o painel carrega sem aparecer.
  showPairing(!hiddenStart)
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
  ipcMain.handle('desktop:get-state', event => { requireLocalAccessPage(event); return appState() })
  ipcMain.handle('desktop:save-pairing', (event, serverUrl: unknown, token: unknown) => {
    requireLocalAccessPage(event)
    const url = String(serverUrl || '').trim().replace(/\/$/, '')
    const code = String(token || '').trim()
    if (!/^https?:\/\//.test(url)) throw new Error('Informe um endereço válido do servidor (https://…).')
    if (!code) throw new Error('Cole o código de pareamento gerado no ZaiZai.')
    settings = { ...settings, serverUrl: url, token: code, storedTokenEnc: undefined,
      setupVersion: 0, computerAccessGranted: false }
    persist()
    syncComputerConnection()
    void loadWebWithSession()
    return appState()
  })
  ipcMain.handle('desktop:open-web', event => {
    requireLocalAccessPage(event)
    void loadWebWithSession()
    return appState()
  })
  ipcMain.handle('desktop:start-login', async event => {
    requireLocalAccessPage(event)
    if (deviceLogin) {
      await deviceLogin.start(
        `${hostname()} (${platformLabel()})`, platformLabel(), app.getVersion())
    }
    return appState()
  })
  ipcMain.handle('desktop:cancel-login', event => {
    requireLocalAccessPage(event)
    settings = { ...settings, deviceCode: '', deviceUserCode: '' }
    persist()
    deviceLogin?.cancel()
    return appState()
  })
  ipcMain.handle('desktop:logout', event => { requireLocalAccessPage(event); return logout() })
  ipcMain.handle('desktop:unpair', event => { requireLocalAccessPage(event); return logout() })
  ipcMain.handle('desktop:pick-workspace', async (event, location: unknown) => {
    requireLocalAccessPage(event)
    const preset = location === 'documents' || location === 'downloads' || location === 'desktop'
      ? app.getPath(location) : undefined
    const picked = await dialog.showOpenDialog(window!, {
      title: 'Escolha uma pasta que os bots poderão acessar',
      defaultPath: preset, properties: ['openDirectory', 'createDirectory'],
    })
    if (!picked.canceled && picked.filePaths[0]) {
      const folder = picked.filePaths[0]
      if (!settings.workspaces.includes(folder)) {
        settings = { ...settings, workspaces: [...settings.workspaces, folder] }
        persist()
        syncComputerConnection()
      }
    }
    return appState()
  })
  ipcMain.handle('desktop:remove-workspace', (event, path: unknown) => {
    requireLocalAccessPage(event)
    settings = { ...settings, workspaces: settings.workspaces.filter(item => item !== String(path || '')) }
    persist()
    syncComputerConnection()
    return appState()
  })
  ipcMain.handle('desktop:save-computer-settings', (event, value: unknown) => {
    requireLocalAccessPage(event)
    const next = (value && typeof value === 'object' ? value : {}) as Dict
    settings = {
      ...settings,
      allowShell: next.allowShell === true,
      allowScreen: next.allowScreen === true,
      allowClipboardRead: next.allowClipboardRead === true,
    }
    persist()
    syncComputerConnection()
    return appState()
  })
  ipcMain.handle('desktop:check-access', async event => {
    requireLocalAccessPage(event)
    const folders = []
    for (const path of settings.workspaces) {
      try {
        if (!computer) throw new Error('Recursos ainda não disponíveis.')
        await computer.fsList({ path })
        folders.push({ path, ok: true })
      } catch {
        folders.push({ path, ok: false })
      }
    }
    return { browser: findBrowser()?.name ?? null, folders, paired: Boolean(settings.token) }
  })
  ipcMain.handle('desktop:complete-setup', (event, value: unknown) => {
    requireLocalAccessPage(event)
    const next = (value && typeof value === 'object' ? value : {}) as Dict
    if (!settings.token) throw new Error('Entre na sua conta antes de autorizar este computador.')
    if (next.browserAccepted !== true) throw new Error('Confirme os acessos antes de concluir.')
    settings = { ...settings, setupVersion: SETUP_VERSION, computerAccessGranted: true }
    persist()
    syncComputerConnection()
    return appState()
  })
  ipcMain.handle('desktop:cloud-only', event => {
    requireLocalAccessPage(event)
    if (!settings.token) throw new Error('Entre na sua conta primeiro.')
    settings = { ...settings, setupVersion: SETUP_VERSION, computerAccessGranted: false }
    syncComputerConnection()
    persist()
    return appState()
  })
  ipcMain.handle('desktop:set-paused', (event, value: unknown) => {
    requireLocalAccessPage(event)
    if (!computerAuthorized(settings)) throw new Error('Autorize este computador antes de pausar.')
    settings = { ...settings, paused: value === true }
    syncComputerConnection()
    persist()
    return appState()
  })
  ipcMain.handle('desktop:set-autostart', (event, value: unknown) => {
    requireLocalAccessPage(event)
    settings = { ...settings, autoStart: value === true }
    persist()
    applyAutostart()
    return appState()
  })
  ipcMain.handle('desktop:open-workspace', async (event, path: unknown) => {
    requireLocalAccessPage(event)
    if (!isConfiguredWorkspace(path, settings.workspaces)) {
      throw new Error('Essa pasta não está liberada neste computador.')
    }
    const error = await shell.openPath(path as string)
    if (error) throw new Error(`Não consegui abrir a pasta: ${error}`)
    return appState()
  })
  ipcMain.handle('desktop:install-update', event => {
    requireLocalAccessPage(event)
    if (updateReady) autoUpdater.quitAndInstall()
    else checkForUpdates()
    return appState()
  })
  ipcMain.handle('quick:send', async (event, text: unknown) => {
    // Só a janela local de pergunta rápida envia; a página web aberta na
    // janela principal (mesmo preload) não pode mandar chat em nome da pessoa.
    if (!quickWindow || event.sender !== quickWindow.webContents) {
      return { ok: false, error: 'Pergunta rápida indisponível nesta janela.' }
    }
    const content = String(text || '').trim()
    if (!content) return { ok: false, error: 'Escreva uma pergunta.' }
    if (!window) return { ok: false, error: 'Abra o app e entre primeiro.' }
    const cookies = await window.webContents.session.cookies.get({
      name: WEB_SESSION_COOKIE, url: settings.serverUrl,
    })
    const cookie = cookies.find(item => !item.expirationDate || item.expirationDate * 1000 > Date.now())
    if (!cookie) {
      window.show()
      window.focus()
      void loadWebWithSession()
      quickWindow?.hide()
      return { ok: false, error: 'Entre no ZaiZai primeiro.' }
    }
    try {
      const response = await fetch(`${settings.serverUrl}/api/chat`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Dot-Request': '1',
          Cookie: `${WEB_SESSION_COOKIE}=${cookie.value}`,
        },
        body: JSON.stringify({ content: content.slice(0, 2000) }),
      })
      if (!response.ok) {
        const body = await response.json().catch(() => ({})) as Dict
        return { ok: false, error: String(body.detail || 'Não consegui enviar.') }
      }
      quickWindow?.hide()
      window.show()
      window.focus()
      loadWeb()
      return { ok: true }
    } catch {
      return { ok: false, error: 'Sem conexão com o servidor.' }
    }
  })
  ipcMain.handle('quick:close', event => {
    if (quickWindow && event.sender === quickWindow.webContents) quickWindow.hide()
  })
  ipcMain.handle('activity:stop', async event => {
    if (!activityWindow || event.sender !== activityWindow.webContents) return { ok: false }
    const [botId] = [...activeBots.keys()]
    if (botId && agent) await agent.agentControl({ bot_id: botId, command: 'stop' }).catch(() => undefined)
    return { ok: true }
  })
}

function appMenu(): Menu {
  return Menu.buildFromTemplate([
    {
      label: 'Arquivo',
      submenu: [
        { label: 'Recarregar', accelerator: 'CmdOrCtrl+R', click: () => window?.reload() },
        { label: 'Painel deste computador', click: () => showPairing() },
        { label: 'Acessos deste computador…', click: () => showPairing() },
        { label: 'Abrir o ZaiZai', click: () => { window?.show(); void loadWebWithSession() } },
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
    const secureStorage = safeStorage.isEncryptionAvailable()
      && (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')
    cipher = secureStorage ? {
      encrypt: plain => {
        try { return safeStorage.encryptString(plain).toString('base64') } catch { return null }
      },
      decrypt: encoded => {
        try { return safeStorage.decryptString(Buffer.from(encoded, 'base64')) } catch { return null }
      },
    } : null
    settings = loadSettings(app.getPath('userData'), cipher)
    persist() // migra token puro legado para cifrado na primeira abertura
    agent = new DesktopAgent(
      join(app.getPath('userData'), 'browser-profiles'),
      (botId, message) => {
        trackActivity(botId, message)
        connection?.publish(botId, message)
      })
    agent.setPaused(settings.paused || !computerAuthorized(settings))
    computer = new ComputerTools(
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
      },
      payload => showNotification(payload))
    deviceLogin = new DeviceLogin(
      () => settings.serverUrl,
      (deviceCode, deviceUserCode) => {
        settings = { ...settings, deviceCode, deviceUserCode }
        persist()
      },
      {
        openExternal: url => shell.openExternal(url),
        onAuthorized: token => {
          settings = { ...settings, token, storedTokenEnc: undefined, deviceCode: '', deviceUserCode: '',
            setupVersion: 0, computerAccessGranted: false }
          persist()
          syncComputerConnection()
          showPairing()
        },
        onChanged: () => refreshTray(),
      })
    Menu.setApplicationMenu(appMenu())
    registerIpc()
    try { app.setAppUserModelId('com.xunseen.zaizai') } catch { /* só Windows */ }
    autoUpdater.on('update-downloaded', () => {
      updateReady = true
      refreshTray()
    })
    autoUpdater.on('error', () => undefined)
    createWindow()
    createTray()
    try {
      globalShortcut.register('CommandOrControl+Shift+Space', toggleQuickWindow)
    } catch { /* atalho ocupado por outro app */ }
    applyAutostart()
    checkForUpdates()
    setInterval(checkForUpdates, 6 * 60 * 60 * 1000)
    if (computerAuthorized(settings)) connection.start()
    else if (settings.deviceCode) deviceLogin.resume(settings.deviceCode, settings.deviceUserCode)
  })

  app.on('before-quit', () => {
    quitting = true
    globalShortcut.unregisterAll()
    deviceLogin?.cancel()
    connection?.stop()
    if (agent) void agent.closeAll()
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
    window?.show()
  })
}
