const assert = require('node:assert/strict')
const { test } = require('node:test')
const { DesktopAgent } = require('../dist/agent.js')

test('openSystem rejects a browser check before navigating', async () => {
  const agent = new DesktopAgent('unused', () => {})
  agent.ensureSession = async () => ({ checking: true })
  await assert.rejects(
    agent.openSystem({ bot_id: 'test', url: 'http://localhost:8899/' }),
    error => error.status === 409)
})

test('pausing stops capture and suppresses queued frames', async () => {
  const published = []
  const commands = []
  const agent = new DesktopAgent('unused', (_bot, message) => published.push(message))
  const cdp = { send: async method => { commands.push(method) } }
  const session = {
    botId: 'test', cdp, casting: true, watching: true, agent: null,
    lastFrame: { type: 'frame', data: 'old' },
  }
  agent.sessions.set('test', session)
  agent.setPaused(true)
  await agent.frame(session, cdp, { sessionId: 1, data: 'private' })
  assert.equal(session.watching, false)
  assert.equal(session.casting, false)
  assert.equal(session.lastFrame, null)
  assert.ok(commands.includes('Page.stopScreencast'))
  assert.deepEqual(published, [])
  await agent.watch('test', true)
  assert.equal(session.watching, false)
})

test('unsubscribe never opens a browser, including while paused', async () => {
  const agent = new DesktopAgent('unused', () => {})
  agent.ensureSession = async () => { throw new Error('must not open') }
  agent.setPaused(true)
  await agent.watch('missing', false)
})
