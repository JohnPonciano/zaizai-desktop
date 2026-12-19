const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdtempSync, readFileSync, rmSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { defaultSettings, saveSettings, settingsPath } = require('../dist/settings.js')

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
