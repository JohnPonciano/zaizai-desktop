# ZaiZai Desktop (Windows/Linux)

App Electron do ZaiZai. Além de abrir o ZaiZai em produção, ele **pareia o
computador da pessoa**: enquanto o app está aberto e conectado, o navegador dos
bots dela roda no **Chrome/Edge já instalado na máquina** (perfil próprio por
bot, separado do perfil pessoal), em vez do Chromium em nuvem. É o mesmo
protocolo do serviço de navegador — o bot vê a mesma tela, clica e digita igual;
só muda onde o navegador mora. Isso resolve sites que bloqueiam IP de servidor
(Google pedia login, Akamai/F5 devolviam 403 etc.).

## Primeiro acesso e autorização do computador (0.2.1+)

Entrar na conta não libera o PC. O app local usa o mesmo shell visual do
ZaiZai principal (sidebar, topbar e status sempre visíveis: conectado neste
PC, pausado ou somente nuvem) e organiza tudo em seções locais — Visão
geral, Pastas liberadas, Recursos e Sua conta — sem wizard de avançar/voltar.
A autorização é um ato explícito na Visão geral (caixa de confirmação +
**Autorizar este computador**); **Usar somente a nuvem** revoga na hora.
Instalações antigas passam pela mesma revisão, sem apagar as pastas já
escolhidas. O terminal continua desligado por padrão.

Até autorizar, a conexão de comandos do PC não é iniciada. Pausar é visível
no topo e na Visão geral, com botão de retomada em um clique — nada de
causa silenciosa de "o bot não abriu meu navegador". A web abre só pelo
botão **Abrir o ZaiZai**. Páginas web e iframes não podem alterar essas
permissões por IPC.

O teste de acessos verifica leitura das pastas escolhidas e a presença de
Chrome/Edge; não executa comandos, não grava arquivos nem captura a tela.
Atualmente o app opera navegador, arquivos autorizados e ferramentas do
sistema. **Não é controle visual completo de qualquer programa do Windows.**

## Como a pessoa usa

1. Baixa o instalador (Windows `.exe` / Linux `.AppImage` ou `.deb`) na página
   de Releases do repositório.
2. Abre o app e toca em **Entrar com a minha conta** — o navegador abre no
   ZaiZai para login e autorização do computador (login único, sem copiar código).
3. No app, escolhe as **pastas liberadas** e os **recursos opcionais**
   (terminal, capturas, área de transferência) e confirma o resumo.
4. Pronto: os bots passam a usar este computador dentro dos acessos escolhidos.
   Fechar o app (ou revogar o pareamento) volta tudo para a nuvem automaticamente.

O código aparece uma vez só — guardamos apenas o hash dele. Revogar em
Integrações desconecta o computador na hora.

## Arquitetura

```
painel (web) ──WS──▶ API ──RPC/WS──▶ app desktop ──Playwright──▶ Chrome/Edge local
                        ▲                │
bots (worker) ──browser.py───────────────┘ (snapshot, act, screenshot, check…)
```

- `src/agent.ts` — porte do serviço Python (`browser/service.py`): perfis
  persistentes por bot em `%APPDATA%/ZaiZai/browser-profiles/<bot_id>` (Linux:
  `~/.config/ZaiZai/browser-profiles`), screencast CDP, snapshot de elementos
  (`data-zz`), autocura de locator, `act` (navigate/click/click_xy/type/key/
  scroll/wait/look), verificação de apps (WhatsApp/Gmail/…) com probes.
- `src/wsClient.ts` — conexão longa com reconexão automática e heartbeat;
  despacha RPC e encaminha eventos do painel (mouse/teclado/abas).
- `src/computer.ts` — **ferramentas do sistema operacional** para os bots:
  `fs_list`/`fs_read`/`fs_write`/`fs_search` só nas pastas que a pessoa liberou
  na tela de pareamento, `shell_exec` (terminal, com permissão dela), `app_open`
  (abrir programa/arquivo/URL), `clipboard_read`/`clipboard_write` e
  `screen_snapshot` (tela do computador) — os dois últimos atrás de permissão
  local. Escrita em arquivo, terminal e abrir programas sempre passam pelo
  cartão de aprovação no chat; o servidor só oferece as ferramentas que este
  computador anunciou nas capacidades (`shell`, `screen`, `clipboardRead`,
  nº de pastas).
- `src/main.ts` — janela (carrega o ZaiZai em produção), tray (fechar esconde
  na bandeja), tela local de pareamento (`renderer/`), IPC mínimo. Login único:
  com o token do pareamento, a janela pede um código de sessão ao servidor e
  abre já logada (cookie web normal); o menu da bandeja tem **Sair da conta**
  (revoga pareamento + sessão no servidor e limpa os cookies locais). Uma
  instância só: abrir de novo foca a janela existente.
- `src/settings.ts` — `settings.json` em `userData`; o token do pareamento é
  guardado **cifrado** (`safeStorage`: DPAPI no Windows, libsecret no Linux) e
  o arquivo antigo com token puro é migrado na primeira abertura.
- Backend (repo `hatchbot`): `desktop_machines` (migração 064), hub WS em
  `backend/app/desktop.py`, rotas `/api/desktop/machines`, roteamento em
  `backend/app/browser.py` (máquina online tem prioridade; sem ela, nuvem) e
  as ferramentas do computador como pseudo-servidor `Computador` no fluxo de
  ferramentas do chat (leitura direta; escrita/terminal com aprovação).
- **Sistemas conectados por bot** (intranet da clínica, sistema da oficina):
  o cadastro (nome + endereço) fica no servidor; o login é feito uma vez no
  perfil local daquele bot, visível para a pessoa (**Entrar agora** abre o
  sistema no Chrome/Edge deste PC — a senha nunca sai daqui). Pelo desktop,
  endereços privados e da rede local são permitidos (inclusive `http://` e
  portas não padrão), exceto o endereço de metadados de nuvem; na nuvem,
  IP privado continua bloqueado. Cada bot pode ter o uso do computador
  desligado nas configurações dele.

Experiência de app: notificações nativas quando um cartão de aprovação aparece
ou uma rotina/tarefa termina (sem duplicar quando a janela está em foco; clicou,
abre a conversa); atalho global `Ctrl+Shift+Espaço` abre a pergunta rápida para
o ZaiZai; bandeja mostra conectado/pausado/desconectado e quem está usando o PC,
com **Pausar computador** (os bots voltam para a nuvem; agentes e captura de tela locais são encerrados) e uma barrinha discreta
“<bot> está usando este computador” com botão Parar enquanto um agente trabalha.

Limitações atuais: sem leitura de cookies com o navegador fechado (o status de
"app conectado" aparece enquanto o navegador do bot está aberto); instaladores
sem assinatura (SmartScreen avisa na primeira abertura). Sem `libsecret`/
keychain seguro, o token fica apenas na memória (será preciso entrar novamente ao reiniciar); nunca é salvo em texto puro. O autostart
usa `setLoginItemSettings` (Windows/macOS); no Linux depende do ambiente
desktop. A atualização automática (`electron-updater`, provedor GitHub
Releases) baixa em segundo plano ao iniciar e a cada 6 h — nada é instalado
sem a pessoa clicar em **Reiniciar para atualizar** na bandeja; no Linux ela
vale para o AppImage (o `.deb` atualiza pelo gerenciador de pacotes).

## Publicar uma nova versão

1. Suba `version` no `package.json` (ex.: `0.2.0` → `0.3.0`) e commite o código.
2. Crie e envie a tag `v<versão>` (`git tag v0.3.0 && git push origin v0.3.0`).
3. O workflow de release gera Windows/Linux e publica na aba Releases; os apps
   instalados passam a ver a atualização sozinhos.
4. Para forçar a atualização de todos, defina `DESKTOP_MIN_VERSION` no Coolify
   (o servidor recusa apps antigos na conexão, com aviso de atualização).

## Desenvolvimento

Pré-requisito: Node 22+. No Windows, ativar **Modo de desenvolvedor**
(Configurações → Privacidade e segurança → Para desenvolvedores) para o
electron-builder extrair o `winCodeSign` (symlinks) — ou gerar com
`signAndEditExecutable: false` no `win`.

```bash
npm ci
npm run typecheck
npm run build
npm start          # abre o app em desenvolvimento

npm run dist:win   # instalador Windows em release/
npm run dist:linux # AppImage + .deb em release/
```

Pela CI: push/PR roda typecheck+build; uma tag `v*` dispara o
[workflow de release](.github/workflows/release.yml), que gera os instaladores
dos dois sistemas e publica na aba Releases deste repositório.

Variável útil: `ZAZAI_BROWSER_PATH` força o caminho do executável do
Chrome/Edge (padrão: detecta Chrome e depois Edge).
