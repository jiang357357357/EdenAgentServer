import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { recordedModel } from '@eden/runtime-pi/testing'
import { EdenDatabase } from '@eden/store'
import { loadConfig } from '../../../src/bootstrap/config.ts'
import { createServices } from '../../../src/bootstrap/services.ts'
import { accountKey, withAccount } from '../../../src/modules/accounts/index.ts'
import { VideoContextBackend } from '../../../src/modules/video/index.ts'

const coreBaseUrl = 'http://127.0.0.1:40011'
const account = { coreBaseUrl, userId: 'test', key: accountKey(coreBaseUrl, 'test') }
// An old speaker kept key 7. Character 7 joined later and received a different session key.
const roster = [{ actorId: 7, characterId: 42 }, { actorId: 'character-7', characterId: 7 }]
type Replies = Parameters<typeof recordedModel>[0]

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-actor-tools-'))
  const db = new EdenDatabase(':memory:', 'mon')
  const services = createServices(db, loadConfig({ EDEN_AGENT_RUNTIME_ORIGIN: 'mon', EDEN_AGENT_DATA_ROOT: root }, root))
  services.permissions.setAutomaticMemory(false)
  t.after(async () => {
    await Promise.all([services.sessions.close(), services.companion.close(), services.mon.close(),
      services.plugins.close(), services.video.close(), services.browser.close()])
    services.questions.close()
    db.close()
    await rm(root, { recursive: true, force: true })
  })
  const session = services.repository.create('Actor tools', roster)
  const model = async (replies: Replies) => {
    const mock = await recordedModel(replies)
    t.after(() => mock.close())
    return mock
  }
  async function run(a: Replies, b: Replies) {
    const director = await model([{ text: JSON.stringify({ beats: roster.map(({ actorId }) => ({ actorId })) }) }])
    const first = await model([...a, { text: 'First reply' }])
    const second = await model([...b, { text: 'Second reply' }])
    services.models.bindActors(session.id, roster.map((actor, i) => ({
      ...actor, main: { model: i ? second.config : first.config, entityId: i + 1, label: String(actor.actorId) },
    })), director.config)
    services.sessions.start(session.id, 'Both actors use their tools')
    await services.sessions.waitForIdle(session.id)
    assert.equal(services.sessions.faultCount(), 0)
    return { first, second }
  }
  return { services, session, run }
}

test('registered memory tools resolve each speaker to their own character before reads and approvals', async t => withAccount(account, async () => {
  const { services, session, run } = await fixture(t)
  const a = { scopeType: 'agent_character' as const, scopeKey: '42' }
  const b = { scopeType: 'agent_character' as const, scopeKey: '7' }
  const old = services.memories.create(a, 'old first')
  const other = services.memories.create(b, 'second private')
  const approvals: string[] = []
  services.repository.events.subscribe(event => {
    if (event.kind !== 'permission.requested') return
    const request = services.permissions.list(session.id).find(item => item.state === 'pending')!
    approvals.push(request.resource)
    services.permissions.resolve(request.id, request.capability === 'memory.write')
  })
  const { first, second } = await run([
    { tool: 'update_memory', input: { id: old.id, content: 'updated first' } },
    { tool: 'search_memories', input: {} },
    { tool: 'forget_memory', input: { id: old.id } },
    { tool: 'forget_memory', input: { id: other.id } },
    { tool: 'remember_memory', input: { content: 'new first' } },
  ], [
    { tool: 'remember_memory', input: { content: 'new second' } },
    { tool: 'search_memories', input: {} },
  ])
  assert.deepEqual(approvals, [`character:42:memory:${old.id}`, `character:42:memory:${old.id}`,
    'character:42:memory:new', 'character:7:memory:new'])
  for (const [actor, expected] of [[first, ['updated first']], [second, ['new second', 'second private']]] as const) {
    const messages = actor.requests[2]!.messages as { role: string; content: string }[]
    const result = JSON.parse(messages.filter(message => message.role === 'tool').at(-1)!.content)
    assert.deepEqual(result.map((item: { content: string }) => item.content).sort(), expected)
  }
  assert.deepEqual(services.memories.search(a).map(item => item.content), ['new first'])
  assert.deepEqual(services.memories.search(b).map(item => item.content).sort(), ['new second', 'second private'])
  assert.doesNotMatch(JSON.stringify(first.requests), /second private/)
  assert.doesNotMatch(JSON.stringify(second.requests), /updated first|new first/)
}))

test('registered video tools use separate job directories for two actors in one session', async t => withAccount(account, async () => {
  const { services, run } = await fixture(t)
  const directories: string[] = []
  t.mock.method(VideoContextBackend.prototype, 'call', async (directory: string) => {
    directories.push(directory)
    return { healthy: true }
  })
  services.permissions.setMode('takeover')
  const check = { tool: 'video_context_doctor', input: {} }
  await run([check], [check])
  assert.equal(directories.length, 2)
  assert.notEqual(directories[0], directories[1])
}))
