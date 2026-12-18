import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Settings {
  serverUrl: string
  token: string
  /** Login por código em andamento (para retomar a espera após reabrir o app). */
  deviceCode: string
  deviceUserCode: string
  /** Pastas que os bots podem ler/escrever (escolhidas pela pessoa). */
  workspaces: string[]
  allowShell: boolean
  allowScreen: boolean
  allowClipboardRead: boolean
}

export const DEFAULT_SERVER_URL = 'https://zaizai.xunseen.com'

export function defaultSettings(): Settings {
  return {
    serverUrl: DEFAULT_SERVER_URL, token: '', deviceCode: '', deviceUserCode: '',
    workspaces: [], allowShell: false, allowScreen: false, allowClipboardRead: false,
  }
}

export function settingsPath(userDataDir: string): string {
  return join(userDataDir, 'settings.json')
}

export function loadSettings(userDataDir: string): Settings {
  const path = settingsPath(userDataDir)
  const fallback = defaultSettings()
  if (!existsSync(path)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Settings>
    return {
      serverUrl: typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()
        ? parsed.serverUrl.trim().replace(/\/$/, '') : DEFAULT_SERVER_URL,
      token: typeof parsed.token === 'string' ? parsed.token.trim() : '',
      deviceCode: typeof parsed.deviceCode === 'string' ? parsed.deviceCode.trim() : '',
      deviceUserCode: typeof parsed.deviceUserCode === 'string' ? parsed.deviceUserCode.trim() : '',
      workspaces: Array.isArray(parsed.workspaces)
        ? parsed.workspaces.filter(value => typeof value === 'string' && value.trim()).map(value => String(value))
        : [],
      allowShell: parsed.allowShell === true,
      allowScreen: parsed.allowScreen === true,
      allowClipboardRead: parsed.allowClipboardRead === true,
    }
  } catch {
    return fallback
  }
}

export function saveSettings(userDataDir: string, settings: Settings): void {
  mkdirSync(userDataDir, { recursive: true })
  writeFileSync(settingsPath(userDataDir), JSON.stringify(settings, null, 2), 'utf8')
}
