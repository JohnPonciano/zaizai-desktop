import { exec } from 'node:child_process'
import {
  existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { RpcError } from './agent'

export interface ComputerSettings {
  workspaces: string[]
  allowShell: boolean
  allowScreen: boolean
  allowClipboardRead: boolean
  paused: boolean
}

interface ClipboardLike {
  readText(): string
  writeText(text: string): void
}

interface ShellLike {
  openPath(path: string): Promise<string>
  openExternal(url: string): Promise<void>
}

interface CapturerLike {
  getSources(options: {
    types: Array<'screen' | 'window'>
    thumbnailSize: { width: number; height: number }
  }): Promise<Array<{ id: string; thumbnail: { toPNG(): Buffer } }>>
}

export interface ComputerDeps {
  clipboard: ClipboardLike
  shell: ShellLike
  desktopCapturer: CapturerLike
}

type Dict = Record<string, unknown>

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'release', 'target', '__pycache__', '.venv'])
const MAX_TEXT_BYTES = 256 * 1024
const MAX_WRITE_BYTES = 1024 * 1024

function isInside(child: string, root: string): boolean {
  const path = relative(root, child)
  return path === '' || (!isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep))
}

/**
 * Ferramentas do sistema operacional para os bots: arquivos das pastas que a
 * pessoa liberou, terminal (com permissão dela), clipboard, abrir programas e
 * tela. Escrita e terminal passam pelo cartão de aprovação do servidor;
 * pastas fora das liberadas nem são alcançáveis daqui.
 */
export class ComputerTools {
  constructor(
    private readonly getSettings: () => ComputerSettings,
    private readonly deps: ComputerDeps,
  ) {}

  capabilities(): Dict {
    const settings = this.getSettings()
    return {
      shell: settings.allowShell,
      screen: settings.allowScreen,
      clipboardRead: settings.allowClipboardRead,
      workspaceCount: this.roots().length,
      paused: settings.paused,
    }
  }

  private roots(): string[] {
    return this.getSettings().workspaces
      .filter(path => existsSync(path))
      .flatMap(path => {
        try { return [realpathSync(path)] } catch { return [] }
      })
  }

  /** Resolve um caminho (relativo cai na primeira pasta liberada) e garante que ele mora numa delas. */
  private resolveInWorkspace(pathArg?: unknown): string {
    const roots = this.roots()
    if (!roots.length) {
      throw new RpcError('Nenhuma pasta liberada neste computador. Escolha uma no app ZaiZai (pareamento).', 403)
    }
    const raw = typeof pathArg === 'string' && pathArg.trim() ? pathArg.trim() : roots[0]
    let candidate = isAbsolute(raw) ? resolve(raw) : resolve(roots[0], raw)
    // A pasta escolhida pela pessoa pode ser um link/junction autorizado.
    // Traduz apenas esse alias explícito; links internos ainda passam pela
    // checagem canônica abaixo e não podem sair do destino autorizado.
    for (const selected of this.getSettings().workspaces) {
      const alias = resolve(selected)
      if (!isInside(candidate, alias)) continue
      try {
        const root = realpathSync(alias)
        if (roots.includes(root)) candidate = resolve(root, relative(alias, candidate))
      } catch { /* uma raiz removida não concede acesso */ }
      break
    }
    if (!roots.some(root => isInside(candidate, root))) {
      throw new RpcError('Caminho fora das pastas liberadas neste computador.', 403)
    }
    // Para escrita com pastas novas, resolve o ancestral existente mais próximo.
    // A validação lexical sozinha não detecta links/junctions para fora da pasta.
    let probe = candidate
    while (!existsSync(probe) && dirname(probe) !== probe) {
      try { lstatSync(probe); break } catch { /* também detecta links quebrados */ }
      probe = dirname(probe)
    }
    let realProbe: string
    try {
      realProbe = realpathSync(probe)
    } catch {
      throw new RpcError('Não foi possível validar o caminho da pasta liberada.', 403)
    }
    const canonical = resolve(realProbe, relative(probe, candidate))
    if (!roots.some(root => isInside(canonical, root))) {
      throw new RpcError('Caminho fora das pastas liberadas neste computador.', 403)
    }
    return canonical
  }

  async fsList(params: Dict): Promise<Dict> {
    const dir = this.resolveInWorkspace(params.path)
    const stat = statSync(dir)
    if (!stat.isDirectory()) throw new RpcError('Não é uma pasta.', 400)
    const entries = readdirSync(dir, { withFileTypes: true })
      .filter(entry => !SKIP_DIRS.has(entry.name) && !entry.isSymbolicLink())
      .slice(0, 200)
      .map(entry => {
        const full = join(dir, entry.name)
        let size: number | null = null
        let modified = ''
        try {
          const info = statSync(full)
          size = entry.isFile() ? info.size : null
          modified = info.mtime.toISOString()
        } catch { /* arquivo sumiu no meio */ }
        return { name: entry.name, type: entry.isDirectory() ? 'dir' : 'file', size, modified }
      })
    return { path: dir, entries }
  }

  async fsRead(params: Dict): Promise<Dict> {
    const file = this.resolveInWorkspace(params.path)
    const stat = statSync(file)
    if (!stat.isFile()) throw new RpcError('Não é um arquivo.', 400)
    const buffer = readFileSync(file).subarray(0, MAX_TEXT_BYTES)
    if (buffer.includes(0)) throw new RpcError('O arquivo parece binário; só leio texto.', 400)
    return {
      path: file,
      text: buffer.toString('utf8'),
      truncated: stat.size > MAX_TEXT_BYTES,
      size: stat.size,
    }
  }

  async fsWrite(params: Dict): Promise<Dict> {
    const file = this.resolveInWorkspace(params.path)
    const content = String(params.content || '')
    if (Buffer.byteLength(content, 'utf8') > MAX_WRITE_BYTES) {
      throw new RpcError('Texto grande demais (máx. 1 MB).', 400)
    }
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, content, 'utf8')
    return { path: file, bytes: Buffer.byteLength(content, 'utf8') }
  }

  async fsSearch(params: Dict): Promise<Dict> {
    const query = String(params.query || '').trim().toLowerCase()
    if (!query) throw new RpcError('Informe o que procurar.', 400)
    const wantContent = params.content === true
    const start = this.resolveInWorkspace(params.path)
    const results: Dict[] = []
    let visited = 0
    const walk = (dir: string, depth: number): void => {
      if (depth > 7 || results.length >= 50 || visited > 3000) return
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (results.length >= 50 || visited > 3000) return
        if (SKIP_DIRS.has(entry.name)) continue
        const full = join(dir, entry.name)
        if (entry.isDirectory()) {
          walk(full, depth + 1)
        } else if (entry.isFile()) {
          visited += 1
          if (entry.name.toLowerCase().includes(query)) {
            results.push({ path: full, name: entry.name })
          } else if (wantContent) {
            try {
              const info = statSync(full)
              if (info.size <= MAX_TEXT_BYTES) {
                const lines = readFileSync(full, 'utf8').split('\n')
                const hit = lines.findIndex(line => line.toLowerCase().includes(query))
                if (hit >= 0) {
                  results.push({ path: full, name: entry.name, line: hit + 1, snippet: lines[hit].slice(0, 200) })
                }
              }
            } catch { /* binário/ilegível: ignora */ }
          }
        }
      }
    }
    walk(start, 0)
    return { results }
  }

  async shellExec(params: Dict): Promise<Dict> {
    if (!this.getSettings().allowShell) {
      throw new RpcError('A pessoa não permitiu comandos de terminal nas configurações do app desktop.', 403)
    }
    const command = String(params.command || '').trim().slice(0, 4000)
    if (!command) throw new RpcError('Informe o comando.', 400)
    const cwd = this.resolveInWorkspace(params.cwd)
    const output = await new Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean }>(
      resolvePromise => {
        exec(command, {
          cwd,
          timeout: 120_000,
          maxBuffer: 1024 * 1024,
          shell: process.platform === 'win32' ? 'powershell.exe' : '/bin/bash',
          windowsHide: true,
        }, (error, stdout, stderr) => {
          const timedOut = Boolean(error && (error as { killed?: boolean }).killed)
          resolvePromise({
            exitCode: error ? (typeof error.code === 'number' ? error.code : null) : 0,
            stdout: String(stdout || '').slice(0, 8000),
            stderr: String(stderr || '').slice(0, 8000),
            timedOut,
          })
        })
      })
    return { cwd, ...output }
  }

  async clipboardRead(): Promise<Dict> {
    if (!this.getSettings().allowClipboardRead) {
      throw new RpcError('A pessoa não permitiu ler a área de transferência nas configurações do app desktop.', 403)
    }
    return { text: this.deps.clipboard.readText().slice(0, 20_000) }
  }

  async clipboardWrite(params: Dict): Promise<Dict> {
    this.deps.clipboard.writeText(String(params.text || '').slice(0, 20_000))
    return { ok: true }
  }

  async appOpen(params: Dict): Promise<Dict> {
    const target = String(params.target || '').trim()
    if (!target) throw new RpcError('Informe o que abrir.', 400)
    let isUrl = false
    try {
      const parsed = new URL(target)
      isUrl = parsed.protocol === 'http:' || parsed.protocol === 'https:'
    } catch { /* caminho local */ }
    if (isUrl) {
      await this.deps.shell.openExternal(target)
      return { ok: true, opened: target }
    }
    const full = resolve(target)
    if (!existsSync(full)) throw new RpcError('Nada encontrado nesse caminho.', 404)
    const error = await this.deps.shell.openPath(full)
    if (error) throw new RpcError(`Não consegui abrir: ${error}`, 502)
    return { ok: true, opened: full }
  }

  async screenSnapshot(): Promise<Dict> {
    if (!this.getSettings().allowScreen) {
      throw new RpcError('A pessoa não permitiu capturar a tela nas configurações do app desktop.', 403)
    }
    const sources = await this.deps.desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1280, height: 800 },
    })
    const primary = sources[0]
    if (!primary) throw new RpcError('Nenhuma tela encontrada.', 502)
    return { png: primary.thumbnail.toPNG().toString('base64') }
  }

  async computerInfo(): Promise<Dict> {
    const settings = this.getSettings()
    return {
      platform: process.platform,
      workspaces: this.roots(),
      allowShell: settings.allowShell,
      allowScreen: settings.allowScreen,
      allowClipboardRead: settings.allowClipboardRead,
    }
  }
}
