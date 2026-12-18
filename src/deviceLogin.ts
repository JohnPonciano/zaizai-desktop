interface DeviceLoginDeps {
  openExternal(url: string): Promise<void>
  onAuthorized(token: string, machineId: string | null): void
  onChanged(): void
}

interface StartResponse {
  device_code: string
  user_code: string
  verification_url: string
  interval?: number
}

/**
 * Login por código: pede um código ao servidor, abre o navegador para a pessoa
 * logar e autorizar, e fica perguntando até o token chegar — aí o app está
 * pareado sem colar código nenhum.
 */
export class DeviceLogin {
  waiting = false
  userCode = ''
  error: string | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private consecutiveFailures = 0

  constructor(
    private readonly getServerUrl: () => string,
    private readonly saveDevice: (deviceCode: string, userCode: string) => void,
    private readonly deps: DeviceLoginDeps,
  ) {}

  private stopPolling(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    this.waiting = false
  }

  cancel(): void {
    this.stopPolling()
    this.error = null
    this.userCode = ''
    this.deps.onChanged()
  }

  async start(name: string, platform: string, appVersion: string): Promise<void> {
    this.stopPolling()
    this.error = null
    let started: StartResponse
    try {
      const response = await fetch(`${this.getServerUrl()}/api/desktop/device/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Dot-Request': '1' },
        body: JSON.stringify({ name, platform, app_version: appVersion }),
      })
      if (!response.ok) throw new Error(`Servidor respondeu ${response.status}.`)
      started = await response.json() as StartResponse
    } catch (error) {
      this.error = error instanceof Error && error.message.includes('fetch')
        ? 'Não consegui falar com o servidor. Confira o endereço e sua internet.'
        : error instanceof Error ? error.message : 'Não consegui começar o login.'
      this.deps.onChanged()
      return
    }
    this.saveDevice(started.device_code, started.user_code)
    this.userCode = started.user_code
    this.waiting = true
    this.consecutiveFailures = 0
    this.deps.onChanged()
    await this.deps.openExternal(started.verification_url).catch(() => undefined)
    const intervalMs = Math.max(2, Number(started.interval || 3)) * 1000
    this.timer = setInterval(() => { void this.poll(started.device_code) }, intervalMs)
  }

  /** Retoma a espera de um login começado antes de fechar o app. */
  resume(deviceCode: string, userCode: string): void {
    if (!deviceCode || this.waiting) return
    this.userCode = userCode
    this.waiting = true
    this.timer = setInterval(() => { void this.poll(deviceCode) }, 3000)
    this.deps.onChanged()
  }

  private async poll(deviceCode: string): Promise<void> {
    let body: { status?: string; token?: string; machine_id?: string | null; detail?: string }
    try {
      const response = await fetch(
        `${this.getServerUrl()}/api/desktop/device/token?device_code=${encodeURIComponent(deviceCode)}`,
        { headers: { 'X-Dot-Request': '1' } })
      body = await response.json().catch(() => ({})) as typeof body
      if (response.status === 410 || response.status === 404) {
        this.stopPolling()
        this.error = String(body.detail || 'O código expirou. Toque em Entrar de novo.')
        this.deps.onChanged()
        return
      }
      if (!response.ok) throw new Error(`Servidor respondeu ${response.status}.`)
    } catch {
      this.consecutiveFailures += 1
      if (this.consecutiveFailures > 20) {
        this.stopPolling()
        this.error = 'Perdi a conexão enquanto aguardava o login. Toque em Entrar de novo.'
        this.deps.onChanged()
      }
      return
    }
    this.consecutiveFailures = 0
    if (body.status === 'authorized' && body.token) {
      this.stopPolling()
      this.userCode = ''
      this.deps.onAuthorized(body.token, body.machine_id ?? null)
      this.deps.onChanged()
    }
  }

  state(): { waiting: boolean; userCode: string; error: string | null } {
    return { waiting: this.waiting, userCode: this.userCode, error: this.error }
  }
}
