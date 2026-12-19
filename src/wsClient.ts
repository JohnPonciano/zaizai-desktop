import WebSocket from 'ws'
import { DesktopAgent, RpcError } from './agent'
import type { ComputerTools } from './computer'
import type { Settings } from './settings'

export type ConnectionStatus = 'disconnected' | 'connecting' | 'connected' | 'error'

type Dict = Record<string, unknown>

function platformName(): string {
  if (process.platform === 'win32') return 'windows'
  if (process.platform === 'darwin') return 'macos'
  return 'linux'
}

/** Liga o computador ao servidor: comandos RPC, tela do painel e heartbeat. */
export class DesktopConnection {
  status: ConnectionStatus = 'disconnected'
  /** Motivo do último fechamento vindo do servidor (ex.: versão mínima). */
  lastCloseReason = ''
  private ws: WebSocket | null = null
  private pingTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private attempts = 0
  private stopped = true

  constructor(
    private readonly getSettings: () => Settings,
    private readonly agent: DesktopAgent,
    private readonly computer: ComputerTools,
    private readonly version: string,
    private readonly onStatus: (status: ConnectionStatus) => void,
    private readonly onNotify?: (payload: { title: string; body: string; url: string }) => void,
  ) {}

  start(): void {
    this.stopped = false
    this.connect()
  }

  stop(): void {
    this.stopped = true
    this.lastCloseReason = ''
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    if (this.pingTimer) clearInterval(this.pingTimer)
    this.reconnectTimer = null
    this.pingTimer = null
    const ws = this.ws
    this.ws = null
    if (ws) ws.terminate()
    this.setStatus('disconnected')
  }

  restart(): void {
    this.stop()
    this.attempts = 0
    this.stopped = false
    this.connect()
  }

  publish(botId: string, message: Dict): void {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify({ kind: 'publish', bot_id: botId, message }))
    }
  }

  private setStatus(status: ConnectionStatus): void {
    this.status = status
    this.onStatus(status)
  }

  private connect(): void {
    const { serverUrl, token } = this.getSettings()
    if (!token) {
      this.setStatus('disconnected')
      return
    }
    this.setStatus('connecting')
    const url = `${serverUrl.replace(/^http/, 'ws')}/api/desktop/connect`
    const ws = new WebSocket(url, {
      headers: {
        'X-Desktop-Token': token,
        'X-Desktop-Platform': platformName(),
        'X-Desktop-Version': this.version,
      },
    })
    this.ws = ws
    ws.on('open', () => {
      this.attempts = 0
      this.lastCloseReason = ''
      this.setStatus('connected')
      ws.send(JSON.stringify({ kind: 'capabilities', capabilities: this.computer.capabilities() }))
      if (this.pingTimer) clearInterval(this.pingTimer)
      this.pingTimer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ kind: 'ping' }))
      }, 20_000)
    })
    ws.on('message', raw => { void this.onMessage(ws, raw.toString()) })
    ws.on('error', () => this.setStatus('error'))
    ws.on('close', (_code, reason) => {
      const text = (reason?.toString('utf8') || '').trim()
      if (text) this.lastCloseReason = text
      if (this.ws === ws) this.ws = null
      if (this.pingTimer) clearInterval(this.pingTimer)
      this.pingTimer = null
      if (!this.stopped) {
        this.setStatus('disconnected')
        this.scheduleReconnect()
      }
    })
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    const delay = Math.min(30_000, 1000 * 2 ** this.attempts) + Math.random() * 500
    this.attempts += 1
    this.reconnectTimer = setTimeout(() => this.connect(), delay)
  }

  private async dispatch(method: string, params: Dict): Promise<unknown> {
    // Pausado bloqueia o trabalho, mas a limpeza do ciclo de vida continua
    // passando (encerrar/parar uma corrida não pode ficar preso no estado).
    const pausedAllowed = ['computer_info', 'profile_status', 'agent_finish', 'agent_control', 'agent_status']
    if (this.getSettings().paused && !pausedAllowed.includes(method)) {
      throw new RpcError('Computador pausado pela pessoa. Os bots estão usando a nuvem.', 503)
    }
    const generation = this.agent.operationGeneration
    const result = await this.dispatchAvailable(method, params)
    if (!pausedAllowed.includes(method)) this.agent.ensureOperation(generation)
    return result
  }

  private async dispatchAvailable(method: string, params: Dict): Promise<unknown> {
    const agent = this.agent
    switch (method) {
      case 'profile_status': return agent.profileStatus(params)
      case 'delete_profile': return agent.deleteProfile(params)
      case 'agent_start': return agent.agentStart(params)
      case 'agent_status': return agent.agentStatus(params)
      case 'agent_control': return agent.agentControl(params)
      case 'agent_act': return agent.agentAct(params)
      case 'agent_finish': return agent.agentFinish(params)
      case 'agent_snapshot': return agent.agentSnapshot(params)
      case 'snapshot': return agent.snapshotPage(params)
      case 'agent_screenshot': return agent.agentScreenshot(params)
      case 'check': return agent.check(params)
      case 'open_system': return agent.openSystem(params)
      default: return this.dispatchComputer(method, params)
    }
  }

  private async dispatchComputer(method: string, params: Dict): Promise<unknown> {
    const computer = this.computer
    switch (method) {
      case 'computer_info': return computer.computerInfo()
      case 'fs_list': return computer.fsList(params)
      case 'fs_read': return computer.fsRead(params)
      case 'fs_write': return computer.fsWrite(params)
      case 'fs_search': return computer.fsSearch(params)
      case 'shell_exec': return computer.shellExec(params)
      case 'clipboard_read': return computer.clipboardRead()
      case 'clipboard_write': return computer.clipboardWrite(params)
      case 'app_open': return computer.appOpen(params)
      case 'screen_snapshot': return computer.screenSnapshot()
      default: throw new RpcError(`Método desconhecido do computador: ${method}`, 400)
    }
  }

  private async onMessage(ws: WebSocket, raw: string): Promise<void> {
    let packet: Dict
    try {
      packet = JSON.parse(raw) as Dict
    } catch {
      return
    }
    const kind = String(packet.kind || '')
    if (kind === 'hello' || kind === 'pong') {
      this.setStatus('connected')
      return
    }
    if (kind === 'rpc') {
      const id = String(packet.id || '')
      const params = (packet.params && typeof packet.params === 'object' ? packet.params : {}) as Dict
      try {
        const result = await this.dispatch(String(packet.method || ''), params)
        ws.send(JSON.stringify({ kind: 'rpc_result', id, ok: true, result }))
      } catch (error) {
        const rpcError = error instanceof RpcError ? error : null
        ws.send(JSON.stringify({
          kind: 'rpc_result', id, ok: false,
          error: {
            message: (error instanceof Error ? error.message : 'O computador falhou na ação.').slice(0, 300),
            status: rpcError?.status ?? 502,
          },
        }))
      }
      return
    }
    if (kind === 'event') {
      if (this.getSettings().paused) return
      const event = packet.event && typeof packet.event === 'object' ? packet.event as Dict : {}
      void this.agent.handleEvent(String(packet.bot_id || ''), event)
      return
    }
    if (kind === 'watch') {
      if (packet.on !== true || !this.getSettings().paused) {
        void this.agent.watch(String(packet.bot_id || ''), packet.on === true)
      }
      return
    }
    if (kind === 'notify') {
      this.onNotify?.({
        title: String(packet.title || 'ZaiZai'),
        body: String(packet.body || ''),
        url: String(packet.url || '/'),
      })
    }
  }
}
