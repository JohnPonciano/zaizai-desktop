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

test('pause also stops a screencast whose start was still pending', async () => {
  const commands = []
  let started
  const start = new Promise(resolve => { started = resolve })
  const agent = new DesktopAgent('unused', () => {})
  const cdp = { send: async method => {
    commands.push(method)
    if (method === 'Page.startScreencast') await start
  } }
  const session = { botId: 'test', cdp, casting: false, watching: true, agent: null }
  agent.sessions.set('test', session)
  const pending = agent.cast(session, true)
  agent.setPaused(true)
  started()
  await pending
  assert.equal(session.casting, false)
  assert.ok(commands.includes('Page.stopScreencast'))
})

test('pause invalidates an agent start still waiting for Chrome, even after resume', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let opened
  const session = { agent: null }
  agent.ensureSession = () => new Promise(resolve => { opened = resolve })
  const pending = agent.agentStart({ bot_id: 'test' })
  agent.setPaused(true)
  agent.setPaused(false)
  opened(session)
  await assert.rejects(pending, error => error.status === 409)
  assert.equal(session.agent, null)
})

test('an action awaiting state publication cannot act after pause', async () => {
  const agent = new DesktopAgent('unused', () => {})
  const session = { agent: { paused: false, stopped: false } }
  agent.sessions.set('test', session)
  let published
  agent.publishState = () => new Promise(resolve => { published = resolve })
  let acted = false
  agent.act = async () => { acted = true }
  const pending = agent.agentAct({ bot_id: 'test', do: 'click' })
  const finishPublication = published
  agent.setPaused(true)
  finishPublication()
  await assert.rejects(pending, error => error.status === 409)
  assert.equal(acted, false)
})

test('an in-flight screenshot is never returned after pause', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let captured
  let started
  const ready = new Promise(resolve => { started = resolve })
  const page = {
    isClosed: () => false, url: () => 'https://example.org/',
    screenshot: () => { started(); return new Promise(resolve => { captured = resolve }) },
  }
  const session = { page, agent: { paused: false, stopped: false } }
  agent.sessions.set('test', session)
  agent.evalJs = async () => 100
  agent.publishState = async () => {}
  const pending = agent.agentScreenshot({ bot_id: 'test' })
  await ready
  agent.setPaused(true)
  captured(Buffer.from('private-image'))
  await assert.rejects(pending, error => error.status === 409)
})

test('RPC dispatch discards all pending work results after pause and resume', async () => {
  const { DesktopConnection } = require('../dist/wsClient.js')
  const agent = new DesktopAgent('unused', () => {})
  let completed
  agent.snapshotPage = () => new Promise(resolve => { completed = resolve })
  const connection = new DesktopConnection(() => ({ paused: false }), agent, {}, '0.2.0', () => {})
  const pending = connection.dispatch('snapshot', { bot_id: 'test' })
  agent.setPaused(true)
  agent.setPaused(false)
  completed({ text: 'private' })
  await assert.rejects(pending, error => error.status === 409)
})

test('snapshot stops before the wantLook capture when its evaluation crosses a pause', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let evaluated
  let started
  const ready = new Promise(resolve => { started = resolve })
  let captures = 0
  const page = { isClosed: () => false, screenshot: async () => { captures += 1 } }
  const session = { page, wantLook: true }
  agent.settle = async () => {}
  agent.appState = async () => undefined
  agent.evalJs = () => { started(); return new Promise(resolve => { evaluated = resolve }) }
  const pending = agent.snapshot(session)
  await ready
  agent.setPaused(true)
  agent.setPaused(false)
  evaluated({ text: 'private', elements: [] })
  await assert.rejects(pending, error => error.status === 409)
  assert.equal(captures, 0)
})

test('a check still opening Chrome cannot navigate after pause', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let opened
  let navigated = false
  const session = { agent: null, watching: false, checking: false }
  agent.ensureSession = () => new Promise(resolve => { opened = resolve })
  agent.runCheck = async () => { navigated = true; return { status: 'ok' } }
  agent.closeSession = async () => {}
  const pending = agent.check({ bot_id: 'test', url: 'http://localhost:8899/' })
  agent.setPaused(true)
  opened(session)
  await assert.rejects(pending, error => error.status === 409)
  assert.equal(navigated, false)
  assert.equal(session.checking, false)
})

test('a check stops before goto when pause happens while creating its tab', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let opened
  let navigated = false
  let closed = false
  const page = {
    isClosed: () => false, goto: async () => { navigated = true },
    close: async () => { closed = true },
  }
  const session = { context: {
    newPage: () => new Promise(resolve => { opened = resolve }),
  } }
  const pending = agent.runCheck(session, { site: true, url: 'http://localhost/' },
    10, agent.operationGeneration)
  agent.setPaused(true)
  opened(page)
  await assert.rejects(pending, error => error.status === 409)
  assert.equal(navigated, false)
  assert.equal(closed, true)
})

test('unsubscribe cancels a subscription still waiting for Chrome', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let opened
  const session = { watching: false, casting: false }
  agent.ensureSession = () => new Promise(resolve => { opened = resolve })
  let cast = false
  agent.cast = async () => { cast = true }
  const pending = agent.watch('test', true)
  await agent.watch('test', false)
  opened(session)
  await pending
  assert.equal(session.watching, false)
  assert.equal(session.casting, false)
  assert.equal(cast, false)
})

test('message handler rejects browser input packets while paused', async () => {
  const { DesktopConnection } = require('../dist/wsClient.js')
  let forwarded = false
  const agent = { handleEvent: async () => { forwarded = true } }
  const connection = new DesktopConnection(() => ({ paused: true }), agent, {}, '0.2.0', () => {})
  await connection.onMessage({}, JSON.stringify({
    kind: 'event', bot_id: 'test', event: { type: 'text', text: 'blocked' },
  }))
  assert.equal(forwarded, false)
})

test('input events reject a pause even if resume happens before Chrome finishes opening', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let opened
  let typed = false
  agent.ensureSession = () => new Promise(resolve => { opened = resolve })
  const pending = agent.handleEvent('test', { type: 'text', text: 'blocked' })
  agent.setPaused(true)
  agent.setPaused(false)
  opened({ agent: null, page: {
    isClosed: () => false, keyboard: { insertText: async () => { typed = true } },
  } })
  await pending
  assert.equal(typed, false)
})

test('input events recheck pause after asynchronous cursor setup', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let cursorReady
  let started
  const ready = new Promise(resolve => { started = resolve })
  let moved = false
  agent.ensureSession = async () => ({ agent: null, page: {
    isClosed: () => false, mouse: { move: async () => { moved = true } },
  } })
  agent.ensureCursor = () => { started(); return new Promise(resolve => { cursorReady = resolve }) }
  const pending = agent.handleEvent('test', { type: 'mouse', action: 'down' })
  await ready
  agent.setPaused(true)
  cursorReady()
  await pending
  assert.equal(moved, false)
})

test('new-tab input cannot navigate if its tab creation crossed a pause', async () => {
  const agent = new DesktopAgent('unused', () => {})
  let opened
  let started
  const ready = new Promise(resolve => { started = resolve })
  let navigated = false
  let closed = false
  agent.ensureSession = async () => ({ agent: null, context: {
    pages: () => [],
    newPage: () => { started(); return new Promise(resolve => { opened = resolve }) },
  } })
  const pending = agent.handleEvent('test', { type: 'new_tab', url: 'https://example.org/' })
  await ready
  agent.setPaused(true)
  opened({ goto: async () => { navigated = true }, close: async () => { closed = true } })
  await pending
  assert.equal(navigated, false)
  assert.equal(closed, true)
})

test('pause releases pressed mouse buttons before accepting resumed movements', async () => {
  const agent = new DesktopAgent('unused', () => {})
  const events = []
  const page = { isClosed: () => false, mouse: {
    move: async () => { events.push('move') },
    down: async ({ button }) => { events.push(`down:${button}`) },
    up: async ({ button }) => { events.push(`up:${button}`) },
  } }
  const session = { agent: null, page }
  agent.ensureSession = async () => session
  agent.ensureCursor = async () => {}
  await agent.handleEvent('test', { type: 'mouse', action: 'down', button: 'left' })
  await agent.handleEvent('test', { type: 'mouse', action: 'down', button: 'right' })
  agent.setPaused(true)
  agent.setPaused(false)
  await agent.handleEvent('test', { type: 'mouse', action: 'move' })
  assert.deepEqual(events, ['move', 'down:left', 'move', 'down:right', 'up:left', 'up:right', 'move'])
  assert.equal(agent.pressedButtons.size, 0)
})

test('agent pause and stop release an in-flight click without a late mouse-up', async () => {
  for (const command of ['pause', 'stop']) {
    const agent = new DesktopAgent('unused', () => {})
    const events = []
    const session = { agent: { paused: false, stopped: false }, page: null }
    const page = { isClosed: () => false, mouse: {
      down: async () => { events.push('down'); await agent.control(session, command) },
      up: async () => { events.push('up') },
    } }
    session.page = page
    agent.ensureCursor = async () => {}
    agent.fingerprint = async () => ''
    agent.humanMove = async () => {}
    agent.publishState = async () => {}
    await agent.act(session, { do: 'click_xy', x: 0.5, y: 0.5 })
    assert.deepEqual(events, ['down', 'up'])
    assert.equal(agent.pressedButtons.size, 0)
  }
})

test('agent finish releases its remaining pressed buttons', async () => {
  const agent = new DesktopAgent('unused', () => {})
  const events = []
  const page = { mouse: {
    down: async () => { events.push('down') },
    up: async () => { events.push('up') },
  } }
  agent.sessions.set('test', { page, agent: {} })
  agent.publishState = async () => {}
  await agent.mouseDown(page)
  await agent.agentFinish({ bot_id: 'test' })
  assert.deepEqual(events, ['down', 'up'])
  assert.equal(agent.pressedButtons.size, 0)
})
