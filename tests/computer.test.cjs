const assert = require('node:assert/strict')
const { test } = require('node:test')
const { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync, existsSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join } = require('node:path')
const { ComputerTools } = require('../dist/computer.js')

test('workspace checks reject traversal and junctions, including new nested paths', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'zaizai-files-'))
  try {
    const root = join(dir, 'allowed')
    const outside = join(dir, 'outside')
    mkdirSync(root); mkdirSync(outside)
    writeFileSync(join(outside, 'private.txt'), 'private')
    symlinkSync(outside, join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    const tools = new ComputerTools(() => ({ workspaces: [root], allowShell: false }), {})
    const alias = join(dir, 'selected-link')
    symlinkSync(root, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const linkedTools = new ComputerTools(() => ({ workspaces: [alias], allowShell: false }), {})
    assert.equal((await linkedTools.fsList({ path: alias })).path, root)
    await linkedTools.fsWrite({ path: join(alias, 'nested/file.txt'), content: 'alias-ok' })
    assert.equal((await linkedTools.fsRead({ path: join(alias, 'nested/file.txt') })).text, 'alias-ok')
    await assert.rejects(linkedTools.fsRead({ path: join(alias, 'escape/private.txt') }),
      error => error.status === 403)
    await assert.rejects(tools.fsRead({ path: '../outside/private.txt' }), error => error.status === 403)
    await assert.rejects(tools.fsRead({ path: 'escape/private.txt' }), error => error.status === 403)
    await assert.rejects(tools.fsWrite({ path: 'escape/new/file.txt', content: 'x' }),
      error => error.status === 403)
    assert.equal(existsSync(join(outside, 'new/file.txt')), false)
    await tools.fsWrite({ path: 'safe/new/file.txt', content: 'ok' })
    assert.equal((await tools.fsRead({ path: 'safe/new/file.txt' })).text, 'ok')
    await assert.rejects(tools.shellExec({ command: 'unused' }), error => error.status === 403)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
