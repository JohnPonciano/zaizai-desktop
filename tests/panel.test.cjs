const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const renderer = readFileSync(join(__dirname, '..', 'renderer', 'onboarding.js'), 'utf8')
const rendererHtml = readFileSync(join(__dirname, '..', 'renderer', 'onboarding.html'), 'utf8')
const main = readFileSync(join(__dirname, '..', 'src', 'main.ts'), 'utf8')

test('panel toggles capture checkbox values before perform re-renders', () => {
  // perform() chama render(state) no início e restaura os valores antigos;
  // ler .checked dentro da ação enviaria o estado anterior ao IPC.
  assert.match(renderer, /const paused = byId\('d-paused'\)\.checked/)
  assert.match(renderer, /desk\.setPaused\(paused\)/)
  assert.doesNotMatch(renderer, /desk\.setPaused\(byId/)
  assert.match(renderer, /const autoStart = byId\('d-autostart'\)\.checked/)
  assert.match(renderer, /desk\.setAutostart\(autoStart\)/)
  assert.doesNotMatch(renderer, /desk\.setAutostart\(byId/)
  assert.match(renderer, /allowShell: byId\('allow-shell'\)\.checked/)
  assert.match(renderer, /desk\.saveComputerSettings\(permissions\)/)
})

test('web launcher stays available outside the authorization-gated view', () => {
  assert.match(rendererHtml, /id="open-web-cloud"/)
  assert.match(renderer, /byId\('open-web-cloud'\)\.addEventListener\('click'/)
  // O botão fora da autorização fica dentro do consent-card, não do authorized-view.
  const consent = rendererHtml.indexOf('id="consent-card"')
  const authorized = rendererHtml.indexOf('id="authorized-view"')
  const cloudButton = rendererHtml.indexOf('id="open-web-cloud"')
  assert.ok(consent > -1 && authorized > consent && cloudButton > consent && cloudButton < authorized)
})

test('cloud-only web launcher completes the choice before opening the web app', () => {
  assert.match(renderer, /byId\('open-web-cloud'\)\.addEventListener\('click', \(\) => \{\s*\/\/ Primeiro conclui[\s\S]*?await desk\.cloudOnly\(\)\s*return desk\.openWeb\(\)/)
})

test('server connection failure reason is displayed in the panel', () => {
  assert.match(rendererHtml, /id="server-banner"/)
  assert.match(renderer, /byId\('server-message'\)\.textContent = state\.serverMessage/)
})

test('login feedback is rendered in the account section too', () => {
  assert.match(rendererHtml, /id="login-message-account"/)
  assert.match(renderer, /byId\('login-message-account'\)\.textContent = loginMsg/)
})

test('autostart toggle stays available outside the authorization-gated view', () => {
  const authorized = rendererHtml.indexOf('id="authorized-view"')
  const autostart = rendererHtml.indexOf('id="d-autostart"')
  const account = rendererHtml.indexOf('data-panel="account"')
  assert.ok(authorized > -1 && autostart > authorized)
  // depois do bloco autorizado: item fica na secao Conta/Sistema
  assert.ok(rendererHtml.indexOf('id="authorized-view"', autostart) === -1)
  assert.ok(account > -1 && autostart > account)
})

test('hidden autostart keeps the panel window hidden', () => {
  assert.match(main, /showPairing\(!hiddenStart\)/)
  assert.match(main, /function showPairing\(announce = true\)/)
})
