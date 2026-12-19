const assert = require('node:assert/strict')
const { test } = require('node:test')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { defaultSettings } = require('../dist/settings.js')
const { SETUP_VERSION, setupReviewed, computerAuthorized, isLocalAccessPage } = require('../dist/setup.js')

test('pairing alone never authorizes this computer, including legacy installs', () => {
  const settings = { ...defaultSettings(), token: 'paired', workspaces: ['previous-choice'], allowShell: true }
  assert.equal(setupReviewed(settings), false)
  assert.equal(computerAuthorized(settings), false)
  assert.equal(computerAuthorized({ ...settings, computerAccessGranted: true }), false)
  assert.equal(computerAuthorized({ ...settings, setupVersion: SETUP_VERSION, computerAccessGranted: true }), true)
  assert.equal(computerAuthorized({ ...settings, setupVersion: SETUP_VERSION, computerAccessGranted: false }), false)
})

test('only the exact local access pages may change permissions', () => {
  const renderer = join(process.cwd(), 'renderer')
  assert.equal(isLocalAccessPage(pathToFileURL(join(renderer, 'onboarding.html')).href, renderer), true)
  assert.equal(isLocalAccessPage(pathToFileURL(join(renderer, 'pairing.html')).href, renderer), true)
  for (const url of [
    'https://zaizai.xunseen.com/', 'https://evil.example/onboarding.html',
    pathToFileURL(join(renderer, 'quick.html')).href,
    pathToFileURL(join(renderer, '..', 'onboarding.html')).href,
    'file://another-computer/share/onboarding.html', 'not-a-url',
  ]) assert.equal(isLocalAccessPage(url, renderer), false, url)
})
