import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export interface Settings {
  serverUrl: string
  token: string
  /**
   * tokenEnc lido do disco, preservado mesmo após descriptografar: uma falha
   * transitória ao recifrar não pode apagar o pareamento. Um token novo limpa
   * este campo; logout também limpa explicitamente ('').
   */
  storedTokenEnc?: string
  /** Login por código em andamento (para retomar a espera após reabrir o app). */
  deviceCode: string
  deviceUserCode: string
  /** Pastas que os bots podem ler/escrever (escolhidas pela pessoa). */
  workspaces: string[]
  allowShell: boolean
  allowScreen: boolean
  allowClipboardRead: boolean
  /** Abrir com o sistema (minimizado na bandeja). Ligado por padrão. */
  autoStart: boolean
  /** Pausado pela pessoa: os bots voltam para a nuvem até retomar. */
  paused: boolean
  /** Revisão local dos acessos, inclusive para instalações anteriores. */
  setupVersion: number
  computerAccessGranted: boolean
}

/** Cifragem do token no disco (DPAPI/libsecret via safeStorage do Electron). */
export interface TokenCipher {
  encrypt(plain: string): string | null
  decrypt(encoded: string): string | null
}

export const DEFAULT_SERVER_URL = 'https://zaizai.xunseen.com'

export function defaultSettings(): Settings {
  return {
    serverUrl: DEFAULT_SERVER_URL, token: '', deviceCode: '', deviceUserCode: '',
    workspaces: [], allowShell: false, allowScreen: false, allowClipboardRead: false,
    autoStart: true, paused: false,
    setupVersion: 0, computerAccessGranted: false,
  }
}

export function settingsPath(userDataDir: string): string {
  return join(userDataDir, 'settings.json')
}

export function loadSettings(userDataDir: string, cipher?: TokenCipher | null): Settings {
  const path = settingsPath(userDataDir)
  const fallback = defaultSettings()
  if (!existsSync(path)) return fallback
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<Settings> & { tokenEnc?: string }
    // Ordem: cifrado (novo) → puro legado (migra no próximo save) → nada.
    // Se existe tokenEnc mas não dá para descriptografar agora, ele é
    // preservado para o save não destruir o pareamento por uma falha temporária.
    let token = ''
    let storedTokenEnc: string | undefined
    if (typeof parsed.tokenEnc === 'string' && parsed.tokenEnc) {
      storedTokenEnc = parsed.tokenEnc
      const decrypted = cipher ? cipher.decrypt(parsed.tokenEnc) : null
      if (decrypted) token = decrypted
    }
    if (!token && typeof parsed.token === 'string') token = parsed.token.trim()
    return {
      ...fallback,
      serverUrl: typeof parsed.serverUrl === 'string' && parsed.serverUrl.trim()
        ? parsed.serverUrl.trim().replace(/\/$/, '') : DEFAULT_SERVER_URL,
      token,
      storedTokenEnc,
      deviceCode: typeof parsed.deviceCode === 'string' ? parsed.deviceCode.trim() : '',
      deviceUserCode: typeof parsed.deviceUserCode === 'string' ? parsed.deviceUserCode.trim() : '',
      workspaces: Array.isArray(parsed.workspaces)
        ? parsed.workspaces.filter(value => typeof value === 'string' && value.trim()).map(value => String(value))
        : [],
      allowShell: parsed.allowShell === true,
      allowScreen: parsed.allowScreen === true,
      allowClipboardRead: parsed.allowClipboardRead === true,
      autoStart: parsed.autoStart !== false,
      paused: parsed.paused === true,
      setupVersion: typeof parsed.setupVersion === 'number' ? parsed.setupVersion : 0,
      computerAccessGranted: parsed.computerAccessGranted === true,
    }
  } catch {
    return fallback
  }
}

export function saveSettings(
  userDataDir: string, settings: Settings, cipher?: TokenCipher | null,
): void {
  mkdirSync(userDataDir, { recursive: true })
  const { token, storedTokenEnc, ...rest } = settings
  const encrypted = token && cipher ? cipher.encrypt(token) : null
  // O token puro nunca volta ao disco, mesmo sem keychain. Sem token novo,
  // o tokenEnc preservado (que não deu para descriptografar) volta intacto —
  // só sai com limpeza explícita (storedTokenEnc '').
  const stored = encrypted
    ? { ...rest, tokenEnc: encrypted }
    : storedTokenEnc
      ? { ...rest, tokenEnc: storedTokenEnc }
      : { ...rest }
  writeFileSync(settingsPath(userDataDir), JSON.stringify(stored, null, 2), 'utf8')
  // O pareamento novo ainda não passou por loadSettings: guarde também a
  // cifra que acabou de ser escrita para proteger os próximos saves.
  if (encrypted) settings.storedTokenEnc = encrypted
}
