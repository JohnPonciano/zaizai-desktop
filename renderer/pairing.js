const desk = window.zaiDesk
const statusEl = document.getElementById('status')
const browserEl = document.getElementById('browser-info')
const serverInput = document.getElementById('server-url')
const tokenInput = document.getElementById('token')
const openButton = document.getElementById('open-web')
const unpairButton = document.getElementById('unpair')
const saveButton = document.getElementById('save')
const workspaceList = document.getElementById('workspace-list')
const shellToggle = document.getElementById('allow-shell')
const screenToggle = document.getElementById('allow-screen')
const clipboardToggle = document.getElementById('allow-clipboard')
const loginButton = document.getElementById('login-btn')
const cancelLoginButton = document.getElementById('cancel-login')
const loginStatus = document.getElementById('login-status')

function setStatus(text, kind) {
  statusEl.textContent = text || ''
  statusEl.className = 'status' + (kind ? ' ' + kind : '')
}

function renderWorkspaces(state) {
  workspaceList.textContent = ''
  const folders = state.workspaces || []
  if (!folders.length) {
    const empty = document.createElement('span')
    empty.textContent = 'Nenhuma pasta liberada — os bots não acessam arquivos até você adicionar uma.'
    empty.style.color = '#71717a'
    workspaceList.appendChild(empty)
    return
  }
  for (const folder of folders) {
    const item = document.createElement('div')
    item.className = 'workspace-item'
    const label = document.createElement('span')
    label.textContent = folder
    const remove = document.createElement('button')
    remove.className = 'ghost'
    remove.type = 'button'
    remove.textContent = 'Remover'
    remove.addEventListener('click', async () => {
      if (desk) render(await desk.removeWorkspace(folder))
    })
    item.appendChild(label)
    item.appendChild(remove)
    workspaceList.appendChild(item)
  }
}

function render(state) {
  if (!state) return
  serverInput.value = state.serverUrl || ''
  if (state.paired) tokenInput.value = '•••••••• (pareado)'
  openButton.classList.toggle('hidden', !state.paired)
  unpairButton.classList.toggle('hidden', !state.paired)
  shellToggle.checked = state.allowShell === true
  screenToggle.checked = state.allowScreen === true
  clipboardToggle.checked = state.allowClipboardRead === true
  renderWorkspaces(state)
  const login = state.deviceLogin || {}
  loginButton.disabled = login.waiting === true || state.paired === true
  loginButton.textContent = state.paired ? 'Conta conectada' : 'Entrar com a minha conta ZaiZai'
  cancelLoginButton.classList.toggle('hidden', login.waiting !== true)
  if (login.error) {
    loginStatus.textContent = login.error
    loginStatus.className = 'status err'
  } else if (login.waiting) {
    loginStatus.textContent = 'No navegador, faça login e autorize' +
      (login.userCode ? ' o código ' + login.userCode : '') +
      '. Assim que autorizar, esta tela se conecta sozinha.'
    loginStatus.className = 'status'
  } else if (!state.paired) {
    loginStatus.textContent = ''
    loginStatus.className = 'status'
  }
  if (state.browser) {
    browserEl.textContent = 'Navegador encontrado: ' + state.browser + ' (perfil separado do ZaiZai).'
    browserEl.className = 'status ok'
  } else {
    browserEl.textContent = 'Nenhum Chrome/Edge encontrado neste computador. Instale o Google Chrome ou o Microsoft Edge para os bots navegarem por aqui.'
    browserEl.className = 'status err'
  }
  if (state.serverMessage) {
    setStatus(state.serverMessage, 'err')
  } else if (state.paused) {
    setStatus('Computador pausado — os bots estão usando a nuvem. Retome na bandeja para voltar a usar este PC.')
  } else if (state.paired) {
    setStatus(state.status === 'connected' ? 'Conectado. Os bots já podem usar este computador.' : 'Pareado — conectando…', state.status === 'connected' ? 'ok' : '')
  }
}

async function saveToggles() {
  if (!desk) return
  render(await desk.saveComputerSettings({
    allowShell: shellToggle.checked,
    allowScreen: screenToggle.checked,
    allowClipboardRead: clipboardToggle.checked,
  }))
  setStatus('Permissões salvas.')
}

document.getElementById('pair-form').addEventListener('submit', async event => {
  event.preventDefault()
  if (!desk) {
    setStatus('Abra esta tela pelo aplicativo ZaiZai.', 'err')
    return
  }
  saveButton.disabled = true
  setStatus('Conectando…')
  try {
    const token = tokenInput.value.startsWith('•') ? '' : tokenInput.value
    const state = await desk.savePairing(serverInput.value, token)
    render(state)
  } catch (error) {
    setStatus(String(error && error.message ? error.message : error), 'err')
  } finally {
    saveButton.disabled = false
  }
})

document.getElementById('pick-workspace').addEventListener('click', async () => {
  if (desk) render(await desk.pickWorkspace())
})
for (const toggle of [shellToggle, screenToggle, clipboardToggle]) {
  toggle.addEventListener('change', () => { void saveToggles() })
}

loginButton.addEventListener('click', async () => {
  if (!desk) return
  loginButton.disabled = true
  loginStatus.textContent = 'Abrindo o navegador…'
  loginStatus.className = 'status'
  try {
    render(await desk.startLogin())
  } catch (error) {
    loginStatus.textContent = String(error && error.message ? error.message : error)
    loginStatus.className = 'status err'
    loginButton.disabled = false
  }
})
cancelLoginButton.addEventListener('click', async () => {
  if (desk) render(await desk.cancelLogin())
})

openButton.addEventListener('click', () => { if (desk) void desk.openWeb() })
unpairButton.addEventListener('click', async () => {
  if (!desk) return
  tokenInput.value = ''
  render(await desk.unpair())
  setStatus('Computador despareado.')
})

if (desk) {
  desk.getState().then(render).catch(() => setStatus('Não consegui ler o estado do app.', 'err'))
  // O login por código termina no processo principal; esta tela só reflete.
  window.setInterval(() => { desk.getState().then(render).catch(() => {}) }, 3000)
} else {
  setStatus('Pré-visualização: abra esta tela pelo aplicativo ZaiZai.', 'err')
}
