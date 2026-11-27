import assert from 'node:assert/strict'
import test from 'node:test'
import { capabilityFixture, fixtureTool } from './fixture.ts'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'
import { randomUUID } from 'node:crypto'

test('Douyin inherits the app catalog, including plugin, MCP, skills and command tools, with execution revocation', async t => {
  const f = await capabilityFixture(); t.after(() => f.close()); f.install(); f.setWorkspace('fixture-workspace')
  f.setTools([fixtureTool('exec_command'), fixtureTool('write_file'), fixtureTool('desktop_click'),
    { ...fixtureTool('mcp_fixture_echo'), source: 'mcp' }, { ...fixtureTool('plugin_fixture_echo'), source: 'plugin' }])
  const app = f.capabilities().registry().tools.map(tool => tool.identity).sort()
  f.setChannel('douyin')
  const capabilities = f.capabilities()
  assert.deepEqual(capabilities.registry().tools.map(tool => tool.identity).sort(), app)
  for (const name of ['exec_command', 'mcp_fixture_echo', 'plugin_fixture_echo', 'echo_skill'])
    assert.ok(capabilities.discover({ query: name, offset: 0, limit: 20 }).tools.some(tool => tool.name === name))
  const tool = capabilities.registry().tools.find(tool => tool.name === 'mcp_fixture_echo')!
  let checks = 0; f.setGuard(async () => { checks++ })
  const context = { callId: 'synthetic', signal: new AbortController().signal }
  assert.deepEqual(await tool.execute({}, context), { ok: true }); assert.equal(checks, 1)
  f.setGuard(async () => { throw new Error('binding revoked') })
  await assert.rejects(tool.execute({}, context), /binding revoked/)
  f.setChannel('qq')
  assert.ok(!f.capabilities().registry().tools.some(tool => tool.name === 'mcp_fixture_echo'))
})

test('video analysis tools are directly exposed only while a native video input is running', async t => {
  const f = await capabilityFixture(); t.after(() => f.close()); f.setChannel('douyin')
  f.setTools([fixtureTool('prepare_video'), fixtureTool('get_video_frames')])
  assert.equal(f.capabilities().tools().some(tool => tool.name === 'prepare_video'), false)
  const inputs = new InputRepository(f.database, f.sessions.events)
  inputs.enqueue(f.session.id, '视频', randomUUID(), { channelContext: { video: true } })
  const active = inputs.claim(f.session.id)!
  assert.equal(f.capabilities().tools().some(tool => tool.name === 'prepare_video'), true)
  assert.equal(f.capabilities().tools().some(tool => tool.name === 'get_video_frames'), true)
  inputs.finish(active)
  assert.equal(f.capabilities().tools().some(tool => tool.name === 'prepare_video'), false)
})
