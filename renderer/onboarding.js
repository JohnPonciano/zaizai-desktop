const desk = window.zaiDesk
const byId = id => document.getElementById(id)
let state = null
let step = 0
let busy = false
let initialized = false

function message(text, error = false) {
  byId('status').textContent = text
  byId('status').classList.toggle('error', error)
}

function showStep(next) {
  if (next > 0 && !state?.paired) return
  step = next
  for (const panel of document.querySelectorAll('[data-panel]')) {
    panel.classList.toggle('hidden', Number(panel.dataset.panel) !== step)
  }
  for (const button of document.querySelectorAll('[data-step]')) {
    if (Number(button.dataset.step) === step) button.setAttribute('aria-current', 'step')
    else button.removeAttribute('aria-current')
    button.disabled = busy || (Number(button.dataset.step) > 0 && !state?.paired)
  }
  byId('progress').textContent = `Etapa ${step + 1} de 4`
  byId('back').classList.toggle('hidden', step === 0)
  byId('next').textContent = step === 3 ? 'Autorizar e abrir o ZaiZai' : 'Continuar'
  byId('next').disabled = busy || !state?.paired || (step === 3 && !byId('confirm').checked)
  byId('cloud-only').disabled = busy || !state?.paired
  for (const button of document.querySelectorAll('[data-folder], #check-access, #logout, #cancel-login')) {
    button.disabled = busy
  }
}

function render(next) {
  state = next
  if (!initialized) {
    initialized = true
    if (state.setupReviewed && state.paired) step = 1
  }
  if (!state.paired) step = 0
  byId('version').textContent = `App ${state.version || ''}`
  byId('account-badge').classList.toggle('hidden', !state.paired)
  byId('login').classList.toggle('hidden', state.paired)
  byId('login').disabled = busy || state.deviceLogin?.waiting === true
  byId('logout').classList.toggle('hidden', !state.paired)
  byId('cancel-login').classList.toggle('hidden', !state.deviceLogin?.waiting)
  byId('account-message').textContent = state.paired
    ? 'Conta conectada. Agora escolha o que os bots poderão usar neste computador.'
    : 'O navegador vai abrir para você entrar e autorizar este computador. Não precisa copiar nenhum código.'
  byId('login-message').textContent = state.deviceLogin?.error ||
    (state.deviceLogin?.waiting ? 'Conclua o login no navegador e volte para cá. Depois vamos escolher os acessos.' : '')
  byId('browser').textContent = state.browser
    ? `${state.browser} encontrado. Os perfis dos bots ficam separados do seu navegador pessoal.`
    : 'Chrome/Edge não encontrado. Instale um deles para usar os sistemas no navegador local.'
  for (const [id, key] of [['allow-shell', 'allowShell'], ['allow-screen', 'allowScreen'], ['allow-clipboard', 'allowClipboardRead']]) {
    byId(id).checked = state[key] === true
    byId(id).disabled = busy
  }
  const folders = byId('folders')
  folders.replaceChildren()
  if (!state.workspaces?.length) {
    const empty = document.createElement('div')
    empty.className = 'empty'
    empty.textContent = 'Nenhuma pasta liberada. Você pode continuar usando só o navegador ou escolher uma pasta agora.'
    folders.appendChild(empty)
  }
  for (const path of state.workspaces || []) {
    const row = document.createElement('div')
    row.className = 'folder'
    const label = document.createElement('span')
    label.textContent = path
    const remove = document.createElement('button')
    remove.type = 'button'
    remove.textContent = 'Remover acesso'
    remove.disabled = busy
    remove.addEventListener('click', () => perform(() => desk.removeWorkspace(path), 'Acesso à pasta removido.'))
    row.append(label, remove)
    folders.appendChild(row)
  }
  const summary = byId('summary')
  summary.replaceChildren()
  const entries = [
    `Navegador local: perfis separados por bot${state.browser ? ` (${state.browser})` : ' — falta instalar Chrome/Edge'}.`,
    ...(state.workspaces?.length ? state.workspaces.map(path => `Pasta: ${path}`) : ['Arquivos: nenhuma pasta liberada.']),
    `Terminal: ${state.allowShell ? 'permitido, sujeito às aprovações do chat' : 'desligado'}.`,
    `Capturas da tela do PC: ${state.allowScreen ? 'permitidas' : 'desligadas'}.`,
    `Leitura da área de transferência: ${state.allowClipboardRead ? 'permitida' : 'desligada'}.`,
  ]
  for (const text of entries) {
    const item = document.createElement('li')
    item.textContent = text
    summary.appendChild(item)
  }
  showStep(step)
}

async function perform(action, success) {
  if (busy || !desk) return
  busy = true
  byId('confirm').checked = false
  if (state) render(state)
  message('')
  try {
    const next = await action()
    if (next) state = next
    if (success) message(success)
  } catch (error) {
    message(error?.message || String(error), true)
  } finally {
    busy = false
    if (state) render(state)
  }
}

byId('login').addEventListener('click', () => perform(() => desk.startLogin()))
byId('cancel-login').addEventListener('click', () => perform(() => desk.cancelLogin()))
byId('logout').addEventListener('click', () => perform(() => desk.logout()))
byId('back').addEventListener('click', () => showStep(Math.max(0, step - 1)))
byId('confirm').addEventListener('change', () => showStep(step))
byId('next').addEventListener('click', () => {
  if (busy) return
  if (step < 3) showStep(step + 1)
  else if (byId('confirm').checked) void perform(() => desk.completeSetup({ browserAccepted: true }))
})
byId('cloud-only').addEventListener('click', () => perform(() => desk.cloudOnly()))
for (const button of document.querySelectorAll('[data-step]')) {
  button.addEventListener('click', () => showStep(Number(button.dataset.step)))
}
for (const button of document.querySelectorAll('[data-folder]')) {
  button.addEventListener('click', () => perform(() => desk.pickWorkspace(button.dataset.folder || undefined), 'Escolha de pasta atualizada.'))
}
for (const id of ['allow-shell', 'allow-screen', 'allow-clipboard']) {
  byId(id).addEventListener('change', () => {
    const permissions = {
      allowShell: byId('allow-shell').checked,
      allowScreen: byId('allow-screen').checked,
      allowClipboardRead: byId('allow-clipboard').checked,
    }
    void perform(() => desk.saveComputerSettings(permissions), 'Recursos escolhidos atualizados.')
  })
}
byId('check-access').addEventListener('click', async () => {
  if (busy || !desk) return
  await perform(async () => {
    const checked = await desk.checkAccess()
    byId('verification').textContent = [
      checked.paired ? '✓ Conta conectada' : '— Falta entrar na conta',
      checked.browser ? `✓ ${checked.browser} encontrado` : '— Falta instalar Chrome/Edge para navegar',
      ...checked.folders.map(folder => `${folder.ok ? '✓ Leitura disponível' : '— Sem acesso de leitura'}: ${folder.path}`),
      'O teste não executa comandos, não escreve arquivos e não captura a tela.',
    ].join('\n')
    return null
  })
})

if (desk) {
  desk.getState().then(render).catch(error => message(error.message, true))
  window.setInterval(() => {
    if (!busy) desk.getState().then(next => { if (!busy) render(next) }).catch(() => {})
  }, 2500)
} else {
  message('Abra esta tela pelo aplicativo ZaiZai.', true)
}
