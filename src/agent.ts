import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { chromium } from 'playwright-core'
import type { BrowserContext, CDPSession, Locator, Page } from 'playwright-core'
import { CURSOR_JS, HEAL_JS, SNAPSHOT_JS, WHATSAPP_CHATS, WHATSAPP_PROBE } from './snapshotJs'
import { findBrowser } from './findBrowser'
import { normalizeUrl } from './url'
import { between, clamp, sleep, suppress } from './util'

export class RpcError extends Error {
  status: number
  constructor(message: string, status = 502) {
    super(message)
    this.status = status
  }
}

export interface AgentState {
  name: string
  goal: string
  run_id: number | null
  step: string
  paused: boolean
  stopped: boolean
}

type Publish = (botId: string, message: Record<string, unknown>) => void
type Dict = Record<string, unknown>
type MouseButton = 'left' | 'right' | 'middle'

const VIEWPORT = { width: 1280, height: 800 }
const MAX_SESSIONS = 6
const MAX_TABS = 6
const APP_LOAD_SECONDS = 25
const CAPTURE_MAX_BYTES = 10 * 1024 * 1024
const CAPTURE_MAX_PIXELS = 20_000_000
const BOT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const KEY_RE = /^[A-Za-z0-9+]{1,40}$/
const LOGIN_URL_RE = /\/(login|signin|sign_in|accounts\/login|i\/flow\/login|checkpoint)\b|\/\/accounts\.google\.com\//i
const COUNTER_RE = /\((\d{1,5})\+?\)/
const STALE_LOCKS = ['SingletonLock', 'SingletonSocket', 'SingletonCookie']

interface BotSession {
  botId: string
  context: BrowserContext
  page: Page | null
  cdp: CDPSession | null
  casting: boolean
  watching: boolean
  lastFrame: Dict | null
  agent: AgentState | null
  checking: boolean
  tabIds: Map<Page, number>
  nextTab: number
  lastElements: Dict[]
  wantLook: boolean
  mouse: { x: number; y: number }
}

interface AppCheckDef {
  url: string
  host: string
  domain?: string
  cookies?: string[]
  probe?: string
  items?: string
  site?: boolean
}

const APP_CHECKS: Record<string, AppCheckDef> = {
  whatsapp: { url: 'https://web.whatsapp.com/', host: 'web.whatsapp.com', probe: WHATSAPP_PROBE, items: WHATSAPP_CHATS },
  instagram: { url: 'https://www.instagram.com/direct/inbox/', host: 'www.instagram.com', domain: 'instagram.com', cookies: ['sessionid'] },
  linkedin: { url: 'https://www.linkedin.com/messaging/', host: 'www.linkedin.com', domain: 'linkedin.com', cookies: ['li_at'] },
  x: { url: 'https://x.com/notifications', host: 'x.com', domain: 'x.com', cookies: ['auth_token'] },
  facebook: { url: 'https://www.facebook.com/notifications', host: 'www.facebook.com', domain: 'facebook.com', cookies: ['c_user'] },
  tiktok: { url: 'https://www.tiktok.com/messages', host: 'www.tiktok.com', domain: 'tiktok.com', cookies: ['sessionid'] },
  gmail: { url: 'https://mail.google.com/mail/u/0/#inbox', host: 'mail.google.com', domain: 'google.com', cookies: ['SID', '__Secure-1PSID'] },
}

function onHost(page: Page, host: string): boolean {
  try {
    return (new URL(page.url()).hostname || '').toLowerCase() === host
  } catch {
    return false
  }
}

function pageLines(text: string): string[] {
  const lines: string[] = []
  const seen = new Set<string>()
  for (const raw of (text || '').split('\n')) {
    const line = raw.split(/\s+/).join(' ').trim().slice(0, 300)
    if (line.length < 3 || seen.has(line)) continue
    seen.add(line)
    lines.push(line)
    if (lines.length >= 400) break
  }
  return lines
}

function unreadFromTitle(title: string): number {
  const match = (title || '').match(COUNTER_RE)
  return match ? Number(match[1]) : 0
}

async function withTimeout<T>(action: Promise<T>, ms: number): Promise<T | undefined> {
  return suppress(() => Promise.race([
    action,
    sleep(ms).then(() => { throw new Error('timeout') }),
  ]))
}

export class DesktopAgent {
  private sessions = new Map<string, BotSession>()
  private opening: Promise<void> = Promise.resolve()
  private paused = false
  private pauseGeneration = 0
  private watchRequests = new Map<string, object>()
  private pressedButtons = new Map<Page, Set<MouseButton>>()
  private inputCleanup: Promise<void> = Promise.resolve()
  private readonly publish: Publish
  private readonly profilesRoot: string

  constructor(profilesRoot: string, publish: Publish) {
    this.profilesRoot = profilesRoot
    this.publish = publish
  }

  private profileDir(botId: string): string {
    if (!BOT_ID_RE.test(botId)) throw new RpcError('Bot inválido.', 400)
    return join(this.profilesRoot, botId)
  }

  private browserPath(): string {
    const found = findBrowser()
    if (!found) {
      throw new RpcError(
        'Nenhum Chrome ou Edge encontrado neste computador. Instale o Google Chrome ou o Microsoft Edge e tente de novo.',
        502)
    }
    return found.path
  }

  // ------------------------------------------------------------ sessão/perfil

  async ensureSession(botId: string): Promise<BotSession> {
    const previous = this.opening
    let release: () => void = () => undefined
    this.opening = new Promise(resolve => { release = resolve })
    await previous
    try {
      return await this.ensureLocked(botId)
    } finally {
      release()
    }
  }

  private async ensureLocked(botId: string): Promise<BotSession> {
    const existing = this.sessions.get(botId)
    if (existing) return existing
    const idle = [...this.sessions.values()].filter(s => !s.agent && !s.watching && !s.checking)
    if (this.sessions.size >= MAX_SESSIONS) {
      const victim = idle[0]
      if (!victim) throw new RpcError('Limite de navegadores abertos.', 429)
      await this.closeSession(victim.botId)
    }
    const dir = this.profileDir(botId)
    mkdirSync(dir, { recursive: true })
    const options = {
      executablePath: this.browserPath(),
      headless: false,
      viewport: VIEWPORT,
      locale: 'pt-BR',
      args: [
        '--disable-blink-features=AutomationControlled',
        '--no-first-run', '--no-default-browser-check', '--mute-audio',
      ],
    }
    let context: BrowserContext
    try {
      context = await chromium.launchPersistentContext(dir, options)
    } catch {
      // Travas Singleton de uma sessão morta fariam o perfil parecer perdido.
      for (const name of STALE_LOCKS) rmSync(join(dir, name), { force: true })
      context = await chromium.launchPersistentContext(dir, options)
    }
    const session: BotSession = {
      botId, context, page: null, cdp: null, casting: false, watching: false,
      lastFrame: null, agent: null, checking: false, tabIds: new Map(), nextTab: 1,
      lastElements: [], wantLook: false, mouse: { x: VIEWPORT.width / 2, y: VIEWPORT.height / 2 },
    }
    this.sessions.set(botId, session)
    context.on('page', page => { void this.opened(session, page) })
    context.on('close', () => {
      if (this.sessions.get(botId) === session) this.sessions.delete(botId)
      // Avisa o rastreador de atividade na hora: sem isto, a barrinha fica
      // presa num bot cuja janela já fechou (e o Parar não limpa o estado).
      this.publish(botId, { type: 'state', url: '', tabs: [], agent: null })
    })
    const first = context.pages()[0]
    if (first) await this.attach(session, first)
    else await context.newPage()
    return session
  }

  async closeSession(botId: string): Promise<void> {
    const session = this.sessions.get(botId)
    if (!session) return
    await suppress(() => session.context.close())
    this.publish(botId, { type: 'state', url: '', tabs: [], agent: null })
    this.sessions.delete(botId)
  }

  async closeAll(): Promise<void> {
    for (const botId of [...this.sessions.keys()]) await this.closeSession(botId)
  }

  /** Encerra toda corrida de agente aberta (usado ao pausar o computador). */
  clearAllAgents(): void {
    this.watchRequests.clear()
    void this.releaseButtons([...this.pressedButtons.keys()])
    for (const session of this.sessions.values()) {
      session.watching = false
      session.lastFrame = null
      void this.cast(session, false)
      if (session.agent) {
        session.agent = null
        void this.publishState(session)
      }
    }
  }

  setPaused(paused: boolean): void {
    this.paused = paused
    if (paused) {
      this.pauseGeneration += 1
      this.clearAllAgents()
    }
  }

  get operationGeneration(): number { return this.pauseGeneration }

  private operationValid(generation: number): boolean {
    return !this.paused && generation === this.pauseGeneration
  }

  ensureOperation(generation: number): void {
    if (!this.operationValid(generation)) {
      throw new RpcError('O computador foi pausado. A operação foi interrompida.', 409)
    }
  }

  private pages(session: BotSession): Page[] {
    return session.context.pages().filter(page => !page.isClosed())
  }

  private findPage(session: BotSession, tabId: unknown): Page | undefined {
    for (const [page, value] of session.tabIds) {
      if (value === tabId && !page.isClosed()) return page
    }
    return undefined
  }

  // ------------------------------------------------------- transmissão (stream)

  private async stateMessage(session: BotSession): Promise<Dict> {
    const tabs: Dict[] = []
    for (const page of this.pages(session)) {
      const title = (await withTimeout(page.title(), 1500)) || ''
      tabs.push({
        id: session.tabIds.get(page) ?? 0,
        title: String(title).slice(0, 120),
        url: page.url(),
        active: page === session.page,
      })
    }
    return {
      type: 'state',
      url: session.page && !session.page.isClosed() ? session.page.url() : '',
      tabs,
      agent: session.agent,
    }
  }

  private async publishState(session: BotSession): Promise<void> {
    this.publish(session.botId, await this.stateMessage(session))
  }

  private track(session: BotSession, page: Page): void {
    if (session.tabIds.has(page)) return
    session.tabIds.set(page, session.nextTab)
    session.nextTab += 1
    page.on('close', () => { void this.closed(session, page) })
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame()) {
        void this.publishState(session)
        void this.ensureCursor(page)
      }
    })
    page.on('load', () => { void this.publishState(session) })
  }

  private async opened(session: BotSession, page: Page): Promise<void> {
    this.track(session, page)
    if (this.pages(session).length > MAX_TABS) {
      await suppress(() => page.close())
      this.publish(session.botId, { type: 'error', message: `Limite de ${MAX_TABS} abas abertas.` })
      return
    }
    await this.attach(session, page)
  }

  private async closed(session: BotSession, page: Page): Promise<void> {
    session.tabIds.delete(page)
    if (this.sessions.get(session.botId) !== session) return
    if (session.page !== page) {
      await suppress(() => this.publishState(session))
      return
    }
    const pages = this.pages(session)
    const next = pages[pages.length - 1] ?? await suppress(() => session.context.newPage())
    if (next && this.sessions.get(session.botId) === session) {
      await suppress(() => this.attach(session, next))
    }
  }

  private async attach(session: BotSession, page: Page): Promise<void> {
    this.track(session, page)
    if (session.cdp) {
      const oldCdp = session.cdp
      await suppress(() => oldCdp.detach())
      session.cdp = null
    }
    session.page = page
    await suppress(() => page.bringToFront())
    const cdp = await session.context.newCDPSession(page)
    session.cdp = cdp
    session.casting = false
    cdp.on('Page.screencastFrame', params => { void this.frame(session, cdp, params) })
    if (session.watching) await this.cast(session, true)
    await this.publishState(session)
  }

  private async frame(session: BotSession, cdp: CDPSession, params: { sessionId: number; data: string }): Promise<void> {
    await suppress(() => cdp.send('Page.screencastFrameAck', { sessionId: params.sessionId }))
    if (session.cdp !== cdp || this.paused || !session.watching) return
    session.lastFrame = { type: 'frame', data: params.data }
    this.publish(session.botId, session.lastFrame)
  }

  private async cast(session: BotSession, on: boolean): Promise<void> {
    if (!session.cdp || session.casting === on) return
    if (on && (this.paused || !session.watching)) return
    const cdp = session.cdp
    await suppress(async () => {
      if (on) {
        await cdp.send('Page.startScreencast', {
          format: 'jpeg', quality: 62, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height,
        })
        if (this.paused || !session.watching || session.cdp !== cdp) {
          await cdp.send('Page.stopScreencast')
          if (session.cdp === cdp) session.casting = false
          return
        }
      } else {
        await cdp.send('Page.stopScreencast')
      }
      if (session.cdp === cdp) session.casting = on
    })
  }

  async watch(botId: string, on: boolean): Promise<void> {
    if (!on) {
      this.watchRequests.delete(botId)
      const existing = this.sessions.get(botId)
      if (existing) {
        existing.watching = false
        existing.lastFrame = null
        await this.cast(existing, false)
      }
      return
    }
    if (this.paused) return
    const request = {}
    const generation = this.pauseGeneration
    this.watchRequests.set(botId, request)
    let session: BotSession
    try {
      session = await this.ensureSession(botId)
    } catch {
      this.publish(botId, { type: 'error', message: 'O navegador não abriu.' })
      return
    }
    if (this.paused || generation !== this.pauseGeneration
      || this.watchRequests.get(botId) !== request) return
    session.watching = on
    if (on) {
      await this.cast(session, true)
      await this.publishState(session)
      if (session.lastFrame) this.publish(botId, session.lastFrame)
    } else {
      await this.cast(session, false)
    }
  }

  // ------------------------------------------------------------- eventos/texto

  /** Roda um script-função da página. No playwright-core, evaluate(string) NÃO
   * chama a arrow function — embrulhamos em (fn)() para executar. */
  private async evalJs<T>(page: Page, js: string, arg?: unknown): Promise<T | undefined> {
    const src = js.trim()
    if (arg !== undefined) return suppress(() => page.evaluate(src, arg)) as Promise<T | undefined>
    return suppress(() => page.evaluate(`(${src})()`)) as Promise<T | undefined>
  }

  private async ensureCursor(page: Page): Promise<void> {
    await this.evalJs(page, CURSOR_JS)
  }

  private agentDriving(session: BotSession): boolean {
    return Boolean(session.agent && !session.agent.paused)
  }

  async handleEvent(botId: string, event: Dict): Promise<void> {
    const generation = this.pauseGeneration
    if (!this.operationValid(generation)) return
    const session = await this.ensureSession(botId).catch(() => null)
    if (!session || !this.operationValid(generation)) return
    await this.inputCleanup
    if (!this.operationValid(generation)) return
    const kind = String(event.type || '')
    if (kind === 'agent_pause' || kind === 'agent_resume' || kind === 'agent_stop') {
      await this.control(session, kind.slice('agent_'.length))
      return
    }
    if (this.agentDriving(session)) return
    if (kind === 'new_tab') {
      await this.newTab(session, event.url, generation)
      return
    }
    if (kind === 'switch_tab') {
      const target = this.findPage(session, event.id)
      if (target && target !== session.page) await this.attach(session, target)
      return
    }
    if (kind === 'close_tab') {
      const target = this.findPage(session, event.id)
      if (target) {
        if (this.pages(session).length === 1) await session.context.newPage()
        if (!this.operationValid(generation)) return
        await suppress(() => target.close())
      }
      return
    }
    const page = session.page
    if (!page || page.isClosed()) return
    if (kind === 'mouse' || kind === 'wheel') await this.ensureCursor(page)
    if (!this.operationValid(generation)) return
    const x = clamp(event.x, 0, VIEWPORT.width)
    const y = clamp(event.y, 0, VIEWPORT.height)
    try {
      if (kind === 'mouse') {
        const button = ['left', 'right', 'middle'].includes(String(event.button)) ? String(event.button) : 'left'
        const clicks = Math.trunc(clamp(event.clicks ?? 1, 1, 3))
        await page.mouse.move(x, y)
        if (!this.operationValid(generation)) return
        if (event.action === 'down') await this.mouseDown(page, button as MouseButton, clicks)
        else if (event.action === 'up') await this.mouseUp(page, button as MouseButton, clicks)
      } else if (kind === 'wheel') {
        await page.mouse.move(x, y)
        if (!this.operationValid(generation)) return
        await page.mouse.wheel(clamp(event.dx, -3000, 3000), clamp(event.dy, -3000, 3000))
      } else if (kind === 'text' && typeof event.text === 'string') {
        await page.keyboard.insertText(event.text.slice(0, 4000))
      } else if (kind === 'key' && typeof event.key === 'string' && KEY_RE.test(event.key)) {
        await page.keyboard.press(event.key)
      } else if (kind === 'navigate' && typeof event.url === 'string') {
        const url = normalizeUrl(event.url, { allowPrivate: true })
        if (!url) {
          this.publish(botId, { type: 'error', message: 'Endereço não permitido.' })
          return
        }
        await page.goto(url, { waitUntil: 'commit', timeout: 25_000 })
      } else if (kind === 'back') {
        await page.goBack({ waitUntil: 'commit', timeout: 15_000 })
      } else if (kind === 'forward') {
        await page.goForward({ waitUntil: 'commit', timeout: 15_000 })
      } else if (kind === 'reload') {
        await page.reload({ waitUntil: 'commit', timeout: 25_000 })
      }
    } catch {
      const message = 'A página demorou para responder.'
      this.publish(botId, { type: 'error', message })
    }
  }

  private async newTab(session: BotSession, rawUrl: unknown, generation: number): Promise<void> {
    if (this.pages(session).length >= MAX_TABS) {
      this.publish(session.botId, { type: 'error', message: `Limite de ${MAX_TABS} abas abertas.` })
      return
    }
    const hasUrl = typeof rawUrl === 'string' && rawUrl.trim().length > 0
    const url = hasUrl ? normalizeUrl(String(rawUrl), { allowPrivate: true }) : null
    if (hasUrl && !url) {
      this.publish(session.botId, { type: 'error', message: 'Endereço não permitido.' })
      return
    }
    const page = await session.context.newPage()
    if (!this.operationValid(generation)) {
      await suppress(() => page.close())
      return
    }
    if (url) await page.goto(url, { waitUntil: 'commit', timeout: 25_000 })
  }

  private async mouseDown(page: Page, button: MouseButton = 'left', clickCount = 1): Promise<void> {
    const buttons = this.pressedButtons.get(page) ?? new Set<MouseButton>()
    buttons.add(button)
    this.pressedButtons.set(page, buttons)
    await page.mouse.down({ button, clickCount })
  }

  private releaseButtons(pages: Iterable<Page>): Promise<void> {
    const releases: Promise<unknown>[] = [this.inputCleanup]
    for (const page of pages) {
      const buttons = this.pressedButtons.get(page)
      this.pressedButtons.delete(page)
      for (const button of buttons ?? []) {
        releases.push(suppress(() => page.mouse.up({ button })))
      }
    }
    this.inputCleanup = Promise.all(releases).then(() => undefined)
    return this.inputCleanup
  }

  private async mouseUp(page: Page, button: MouseButton = 'left', clickCount = 1): Promise<void> {
    try {
      await page.mouse.up({ button, clickCount })
    } finally {
      const buttons = this.pressedButtons.get(page)
      buttons?.delete(button)
      if (!buttons?.size) this.pressedButtons.delete(page)
    }
  }

  // ------------------------------------------------------------------- agente

  private async control(session: BotSession, command: unknown): Promise<void> {
    if (!session.agent) return
    if (command === 'resume') {
      const agent = session.agent
      await this.inputCleanup
      if (session.agent !== agent) return
    }
    if (command === 'pause') session.agent = { ...session.agent, paused: true, step: 'Você está no controle' }
    else if (command === 'resume') session.agent = { ...session.agent, paused: false, step: 'Voltando ao trabalho…' }
    else if (command === 'stop') session.agent = { ...session.agent, stopped: true, paused: false, step: 'Parando…' }
    else return
    if (command !== 'resume' && session.page) await this.releaseButtons([session.page])
    await this.publishState(session)
  }

  private runningAgent(botId: string): BotSession {
    const session = this.sessions.get(botId)
    if (!session || !session.agent) throw new RpcError('O bot não está usando o navegador.', 404)
    return session
  }

  private assertAgentCurrent(session: BotSession, generation: number, agent: AgentState | null): void {
    if (this.paused || generation !== this.pauseGeneration || !agent
      || session.agent !== agent || agent.paused || agent.stopped) {
      throw new RpcError('A navegação foi pausada ou interrompida.', 409)
    }
  }

  // ---------------------------------------------------------------------- RPC

  async profileStatus(params: Dict): Promise<Dict> {
    const botId = String(params.bot_id || '')
    const session = this.sessions.get(botId)
    if (session) {
      const cookies = (await session.context.cookies()).map(c => ({ domain: c.domain, name: c.name }))
      return { running: true, has_profile: true, cookies }
    }
    const dir = this.profileDir(botId)
    return { running: false, has_profile: existsSync(dir), cookies: [] }
  }

  async deleteProfile(params: Dict): Promise<Dict> {
    const botId = String(params.bot_id || '')
    await this.closeSession(botId)
    const dir = this.profileDir(botId)
    rmSync(dir, { recursive: true, force: true })
    return {}
  }

  async agentStart(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    if (this.paused) throw new RpcError('O computador está pausado.', 409)
    const botId = String(params.bot_id || '')
    const session = await this.ensureSession(botId)
    await this.inputCleanup
    if (this.paused || generation !== this.pauseGeneration) {
      throw new RpcError('O computador foi pausado antes de iniciar a navegação.', 409)
    }
    if (session.agent) throw new RpcError('O bot já está usando o navegador.', 409)
    session.agent = {
      name: String(params.name || 'Bot').slice(0, 48),
      goal: String(params.goal || '').slice(0, 500),
      run_id: typeof params.run_id === 'number' ? params.run_id : null,
      step: 'Começando…',
      paused: false,
      stopped: false,
    }
    await this.publishState(session)
    return { ...session.agent }
  }

  async agentStatus(params: Dict): Promise<Dict> {
    return { ...this.runningAgent(String(params.bot_id || '')).agent! }
  }

  async agentControl(params: Dict): Promise<Dict> {
    const session = this.runningAgent(String(params.bot_id || ''))
    const runId = params.run_id
    if (runId === undefined || runId === null || runId === session.agent!.run_id) {
      await this.control(session, params.command)
    }
    return { ...session.agent! }
  }

  async agentFinish(params: Dict): Promise<Dict> {
    const session = this.sessions.get(String(params.bot_id || ''))
    if (session?.agent) {
      session.agent = null
      if (session.page) await this.releaseButtons([session.page])
      await this.publishState(session)
    }
    return {}
  }

  async agentSnapshot(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    const result = await this.snapshot(this.runningAgent(String(params.bot_id || '')))
    this.ensureOperation(generation)
    return result
  }

  async snapshotPage(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    const session = this.sessions.get(String(params.bot_id || ''))
    if (!session) throw new RpcError('O navegador do bot está fechado.', 404)
    const result = await this.snapshot(session)
    this.ensureOperation(generation)
    return result
  }

  async agentScreenshot(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    const session = this.runningAgent(String(params.bot_id || ''))
    const agent = session.agent
    this.assertAgentCurrent(session, generation, agent)
    const page = session.page
    if (!page || page.isClosed() || !page.url().startsWith('http')) {
      throw new RpcError('Não há uma página aberta para capturar.', 409)
    }
    if (session.agent?.paused || session.agent?.stopped) {
      throw new RpcError('A navegação foi pausada ou interrompida.', 409)
    }
    const pixels = (await this.evalJs<number>(page, `() => {
      const root = document.scrollingElement || document.documentElement
      return Math.max(innerWidth, root.scrollWidth) * Math.max(innerHeight, root.scrollHeight)
    }`)) ?? 0
    this.assertAgentCurrent(session, generation, agent)
    if (pixels > CAPTURE_MAX_PIXELS) {
      throw new RpcError('A página é grande demais para uma captura inteira.', 413)
    }
    const image = await page.screenshot({ fullPage: true, scale: 'css', animations: 'disabled', timeout: 12_000 })
      .catch(() => { throw new RpcError('Não consegui capturar a página inteira.', 502) })
    this.assertAgentCurrent(session, generation, agent)
    if (image.length > CAPTURE_MAX_BYTES) {
      throw new RpcError('A captura da página inteira excedeu 10 MB.', 413)
    }
    return { png: image.toString('base64') }
  }

  async agentAct(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    const session = this.runningAgent(String(params.bot_id || ''))
    const agent = session.agent!
    if (agent.stopped) return { ok: false, stopped: true }
    if (agent.paused) return { ok: false, paused: true }
    session.agent = { ...agent, step: String(params.label || '').slice(0, 160) || 'Trabalhando…' }
    const active = session.agent
    await this.publishState(session)
    await this.inputCleanup
    this.assertAgentCurrent(session, generation, active)
    const error = await this.act(session, params, generation, active)
    return { ok: error === null, error }
  }

  /** Abre um sistema cadastrado do bot (intranet inclusa), visível para a pessoa logar. */
  async openSystem(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    const botId = String(params.bot_id || '')
    const url = normalizeUrl(String(params.url || ''), { allowPrivate: true })
    if (!url) throw new RpcError('Endereço não permitido.', 400)
    const session = await this.ensureSession(botId)
    this.ensureOperation(generation)
    if (session.checking) {
      throw new RpcError('O navegador está sendo conferido. Aguarde antes de abrir o sistema.', 409)
    }
    if (session.agent && !session.agent.stopped) {
      throw new RpcError(
        'O bot já está usando o navegador agora. Pare a navegação dele antes de abrir o sistema.', 409)
    }
    const page = session.page && !session.page.isClosed()
      ? session.page
      : await session.context.newPage()
    this.ensureOperation(generation)
    await page.goto(url, { waitUntil: 'commit', timeout: 25_000 })
    await this.publishState(session)
    return { ok: true, url: page.url() }
  }

  async check(params: Dict): Promise<Dict> {
    const generation = this.pauseGeneration
    const botId = String(params.bot_id || '')
    let check: AppCheckDef | undefined
    if (typeof params.url === 'string' && params.url) {
      if (!params.url.startsWith('https://') && !params.url.startsWith('http://')) {
        throw new RpcError('Endereço não permitido.', 400)
      }
      const normalized = normalizeUrl(params.url, { allowPrivate: true })
      if (!normalized) throw new RpcError('Endereço não permitido.', 400)
      check = { url: normalized, host: (new URL(normalized).hostname || '').toLowerCase(), site: true }
    } else {
      check = APP_CHECKS[String(params.app || '')]
      if (!check) throw new RpcError('App sem verificação.', 400)
    }
    const timeout = clamp(params.timeout ?? 45, 5, 120)
    const wasOpen = this.sessions.has(botId)
    const session = await this.ensureSession(botId)
    if (session.checking) throw new RpcError('Já estou conferindo esse navegador.', 409)
    session.checking = true
    let result: Dict
    try {
      this.ensureOperation(generation)
      result = await this.runCheck(session, check, timeout, generation)
    } catch {
      result = { status: 'error' }
    } finally {
      session.checking = false
    }
    if (!wasOpen && !session.agent && !session.watching) {
      await this.closeSession(botId)
    }
    result.closed = !this.sessions.has(botId)
    this.ensureOperation(generation)
    return result
  }

  // -------------------------------------------------------------- snapshot/act

  private async settle(page: Page): Promise<void> {
    await suppress(() => page.waitForLoadState('domcontentloaded', { timeout: 8_000 }))
    await sleep(600)
  }

  private async waitProbe(page: Page, check: AppCheckDef, timeoutSeconds: number): Promise<string | null> {
    if (!check.probe) {
      await suppress(() => page.waitForLoadState('domcontentloaded', { timeout: timeoutSeconds * 1000 }))
      await suppress(() => page.waitForLoadState('networkidle', { timeout: Math.min(timeoutSeconds, 8) * 1000 }))
      await sleep(1000)
      return LOGIN_URL_RE.test(page.url()) ? 'login' : 'ready'
    }
    const deadline = Date.now() + timeoutSeconds * 1000
    while (Date.now() < deadline) {
      const state = await this.evalJs<string>(page, check.probe as string)
      if (state === 'ready' || state === 'login') return state
      await sleep(500)
    }
    return null
  }

  private async appState(page: Page): Promise<string | undefined> {
    const check = Object.values(APP_CHECKS).find(item => item.probe && onHost(page, item.host))
    if (!check) return undefined
    const state = await this.waitProbe(page, check, APP_LOAD_SECONDS)
    return state === 'ready' ? 'logged_in' : state === 'login' ? 'login_required' : 'loading'
  }

  private async snapshot(session: BotSession): Promise<Dict> {
    const generation = this.pauseGeneration
    this.ensureOperation(generation)
    const page = session.page
    if (!page || page.isClosed()) return { url: '', title: '', text: '', elements: [] }
    await this.settle(page)
    this.ensureOperation(generation)
    const state = await this.appState(page)
    this.ensureOperation(generation)
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await this.evalJs<Dict>(page, SNAPSHOT_JS)
      this.ensureOperation(generation)
      if (result && typeof result === 'object') {
        if (state) result.app_state = state
        session.lastElements = Array.isArray(result.elements) ? result.elements as Dict[] : []
        if (session.wantLook) {
          session.wantLook = false
          const shot = await suppress(() => page.screenshot({ type: 'jpeg', quality: 55, timeout: 10_000 }))
          this.ensureOperation(generation)
          if (shot) result.screenshot = shot.toString('base64')
        }
        return result
      }
      await sleep(1000)
      this.ensureOperation(generation)
    }
    return { url: page.url(), title: '', text: '', elements: [] }
  }

  private async humanMove(
    session: BotSession, page: Page, x: number, y: number, ensureActive: () => void,
  ): Promise<void> {
    const { x: sx, y: sy } = session.mouse
    const dist = Math.max(Math.abs(x - sx), Math.abs(y - sy))
    const steps = Math.max(6, Math.min(24, Math.trunc(dist / 40)))
    const px = -(y - sy)
    const py = x - sx
    const norm = Math.max(1, Math.hypot(px, py))
    const bend = between(-0.12, 0.12) * dist
    for (let i = 1; i <= steps; i++) {
      ensureActive()
      const t = i / steps
      const arc = Math.sin(Math.PI * t) * bend
      const jitter = i < steps ? between(-1.5, 1.5) : 0
      await page.mouse.move(
        sx + (x - sx) * t * t + (px / norm) * arc + jitter,
        sy + (y - sy) * t * t + (py / norm) * arc + jitter)
      await sleep(between(8, 22))
    }
    ensureActive()
    await page.mouse.move(x, y)
    session.mouse = { x, y }
    await sleep(between(90, 220))
  }

  private async resolveTarget(session: BotSession, page: Page, index: number): Promise<Locator | null> {
    const expected = session.lastElements[index - 1]
    if (expected && Number(expected.index) === index) {
      await this.evalJs(page, HEAL_JS, {
        index,
        tag: String(expected.tag || ''),
        kind: String(expected.kind || ''),
        label: String(expected.label || ''),
      })
    }
    const locator = page.locator(`[data-zz="${index}"]`).first()
    if (await locator.count() === 0) return null
    await suppress(() => locator.waitFor({ state: 'visible', timeout: 5_000 }))
    return locator
  }

  private async visibleBox(locator: Locator): Promise<{ x: number; y: number; width: number; height: number } | null> {
    for (let i = 0; i < 4; i++) {
      await suppress(() => locator.scrollIntoViewIfNeeded({ timeout: 1_500 }))
      const box = await suppress(() => locator.boundingBox({ timeout: 1_500 }))
      if (box && box.width >= 2 && box.height >= 2) return box
      await sleep(300)
    }
    return null
  }

  private async fingerprint(page: Page): Promise<string> {
    const text = await this.evalJs<string>(page,
      `() => (document.body ? document.body.innerText.slice(0, 6000) : '')`)
    return typeof text === 'string' ? text : ''
  }

  private async waitTextChange(page: Page, before: string): Promise<void> {
    for (let i = 0; i < 10; i++) {
      await sleep(300)
      if (await this.fingerprint(page) !== before) return
    }
  }

  private async act(
    session: BotSession, step: Dict, generation = this.pauseGeneration, agent = session.agent,
  ): Promise<string | null> {
    const ensureActive = () => this.assertAgentCurrent(session, generation, agent)
    ensureActive()
    const page = session.page
    if (!page || page.isClosed()) return 'Nenhuma aba aberta.'
    await this.ensureCursor(page)
    ensureActive()
    const kind = String(step.do || '')
    try {
      if (kind === 'navigate') {
        const url = normalizeUrl(String(step.url || ''), { allowPrivate: true })
        if (!url) return 'Endereço não permitido.'
        ensureActive()
        await page.goto(url, { waitUntil: 'commit', timeout: 25_000 })
      } else if (kind === 'click') {
        const index = Math.trunc(clamp(step.index, 1, 500))
        const target = await this.resolveTarget(session, page, index)
        if (!target) return 'Não encontrei o elemento na tela.'
        const box = await this.visibleBox(target)
        if (!box) return 'O elemento não está visível.'
        const before = await this.fingerprint(page)
        await this.humanMove(session, page, box.x + box.width / 2 + between(-2, 2), box.y + box.height / 2 + between(-2, 2), ensureActive)
        ensureActive()
        await this.mouseDown(page)
        await sleep(between(50, 120))
        ensureActive()
        await this.mouseUp(page)
        await this.waitTextChange(page, before)
      } else if (kind === 'click_xy') {
        const x = clamp(step.x, 0, 1) * VIEWPORT.width
        const y = clamp(step.y, 0, 1) * VIEWPORT.height
        const before = await this.fingerprint(page)
        await this.humanMove(session, page, x, y, ensureActive)
        ensureActive()
        await this.mouseDown(page)
        await sleep(between(50, 120))
        ensureActive()
        await this.mouseUp(page)
        await this.waitTextChange(page, before)
      } else if (kind === 'look') {
        session.wantLook = true
      } else if (kind === 'type') {
        const index = Math.trunc(clamp(step.index, 1, 500))
        const target = await this.resolveTarget(session, page, index)
        if (!target) return 'Não encontrei o campo na tela.'
        const box = await this.visibleBox(target)
        if (box) {
          await this.humanMove(session, page, box.x + box.width / 2, box.y + box.height / 2, ensureActive)
          ensureActive()
          await this.mouseDown(page)
          await sleep(between(40, 90))
          ensureActive()
          await this.mouseUp(page)
        }
        const text = String(step.text || '').slice(0, 4000)
        ensureActive()
        if (text.length > 300) await page.keyboard.insertText(text)
        else for (const character of text) {
          ensureActive()
          await page.keyboard.type(character, { delay: between(45, 95) })
        }
        if (step.submit) {
          await sleep(between(200, 400))
          ensureActive()
          await page.keyboard.press('Enter')
        }
      } else if (kind === 'key') {
        const key = String(step.key || '')
        if (!KEY_RE.test(key)) return 'Tecla inválida.'
        await sleep(between(80, 200))
        ensureActive()
        await page.keyboard.press(key)
      } else if (kind === 'scroll') {
        const cx = VIEWPORT.width / 2
        const cy = VIEWPORT.height / 2
        ensureActive()
        await page.mouse.move(cx, cy)
        session.mouse = { x: cx, y: cy }
        const total = step.direction === 'up' ? -650 : 650
        for (const part of [0.5, 0.3, 0.2]) {
          ensureActive()
          await page.mouse.wheel(0, total * part)
          await sleep(between(120, 300))
        }
      } else if (kind === 'wait') {
        await sleep(between(1500, 2500))
      } else {
        return 'Passo desconhecido.'
      }
    } catch (error) {
      return error instanceof Error && error.message.includes('Timeout')
        ? 'A página demorou para responder.'
        : 'O navegador não conseguiu concluir esse passo.'
    }
    await this.settle(page)
    return null
  }

  // -------------------------------------------------------------------- check

  private async runCheck(
    session: BotSession, check: AppCheckDef, timeout: number, generation: number,
  ): Promise<Dict> {
    this.ensureOperation(generation)
    let page: Page | null = check.site
      ? null
      : (this.pages(session).find(tab => onHost(tab, check.host)) ?? null)
    let temporary: Page | null = null
    try {
      if (!page) {
        if (session.watching || session.agent) return { status: 'busy' }
        const current = session.page && !session.page.isClosed() ? session.page : null
        if (current && (current.url() === '' || current.url() === 'about:blank')) {
          page = current
        } else {
          page = await session.context.newPage()
          temporary = page
        }
        this.ensureOperation(generation)
        await page.goto(check.url, { waitUntil: 'commit', timeout: timeout * 1000 })
      }
      const result = await this.readApp(page, check, timeout)
      this.ensureOperation(generation)
      return result
    } finally {
      const toClose = temporary
      if (toClose && !toClose.isClosed()) await suppress(() => toClose.close())
    }
  }

  private async readApp(page: Page, check: AppCheckDef, timeout: number): Promise<Dict> {
    const state = await this.waitProbe(page, check, timeout)
    if (state === null) return { status: 'timeout' }
    if (state === 'login') return { status: 'needs_login' }
    if (check.site) {
      const title = (await suppress(() => page.title())) || ''
      const text = await this.evalJs<string>(page, `() => document.body ? document.body.innerText : ''`)
      return {
        status: 'ok', unread: 0, title: String(title).slice(0, 200),
        lines: pageLines(typeof text === 'string' ? text : ''),
      }
    }
    let title = ''
    for (let i = 0; i < 4; i++) {
      title = (await suppress(() => page.title())) || ''
      if (unreadFromTitle(title)) break
      await sleep(500)
    }
    const unread = unreadFromTitle(title)
    const result: Dict = { status: 'ok', unread }
    if (unread > 0) {
      if (check.items) {
        const items = await this.evalJs<unknown>(page, check.items as string)
        result.items = Array.isArray(items) ? items : []
      } else {
        const text = await this.evalJs<string>(page, `() => document.body ? document.body.innerText : ''`)
        result.text = pageLines(typeof text === 'string' ? text : '').join('\n').slice(0, 4000)
      }
    }
    return result
  }
}
