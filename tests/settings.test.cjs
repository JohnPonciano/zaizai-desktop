const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdtempSync, readFileSync, writeFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { defaultSettings, loadSettings, saveSettings, settingsPath } = require('../dist/settings.js')

test('keychain failure never persists a plaintext token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zaizai-settings-'))
  try {
    const settings = { ...defaultSettings(), token: 'test-session-secret' }
    for (const cipher of [null, { encrypt: () => null }]) {
      saveSettings(dir, settings, cipher)
      const saved = readFileSync(settingsPath(dir), 'utf8')
      assert.equal(saved.includes('test-session-secret'), false)
      assert.equal(JSON.parse(saved).token, undefined)
    }
    saveSettings(dir, { ...defaultSettings(), storedTokenEnc: 'existing-ciphertext' }, null)
    assert.equal(JSON.parse(readFileSync(settingsPath(dir), 'utf8')).tokenEnc, 'existing-ciphertext')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('successful decryption followed by failed encryption preserves the existing ciphertext', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zaizai-settings-'))
  try {
    writeFileSync(settingsPath(dir), JSON.stringify({
      ...defaultSettings(), token: undefined, tokenEnc: 'existing-ciphertext',
    }))
    const cipher = { decrypt: () => 'test-session-secret', encrypt: () => null }
    const settings = loadSettings(dir, cipher)
    assert.equal(settings.token, 'test-session-secret')
    saveSettings(dir, { ...settings, autoStart: false }, cipher)
    const saved = JSON.parse(readFileSync(settingsPath(dir), 'utf8'))
    assert.equal(saved.tokenEnc, 'existing-ciphertext')
    assert.equal(saved.token, undefined)
    saveSettings(dir, { ...settings, token: '', storedTokenEnc: '' }, cipher)
    assert.equal(JSON.parse(readFileSync(settingsPath(dir), 'utf8')).tokenEnc, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a freshly paired token retains its successful save across a later encryption failure', () => {
  const dir = mkdtempSync(join(tmpdir(), 'zaizai-settings-'))
  try {
    const settings = { ...defaultSettings(), token: 'new-session-secret' }
    saveSettings(dir, settings, { encrypt: () => 'fresh-ciphertext' })
    assert.equal(settings.storedTokenEnc, 'fresh-ciphertext')
    settings.autoStart = false
    saveSettings(dir, settings, { encrypt: () => null })
    const saved = JSON.parse(readFileSync(settingsPath(dir), 'utf8'))
    assert.equal(saved.tokenEnc, 'fresh-ciphertext')
    assert.equal(saved.token, undefined)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
