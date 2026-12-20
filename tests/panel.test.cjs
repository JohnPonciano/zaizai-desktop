const assert = require('node:assert/strict')
const { test } = require('node:test')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')

const renderer = readFileSync(join(__dirname, '..', 'renderer', 'onboarding.js'), 'utf8')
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

test('hidden autostart keeps the panel window hidden', () => {
  assert.match(main, /showPairing\(!hiddenStart\)/)
  assert.match(main, /function showPairing\(announce = true\)/)
})
