import { withAccount, accountKey } from '../src/modules/accounts/index.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { loadConfig } from '../src/bootstrap/config.ts'
import { createServices } from '../src/bootstrap/services.ts'
import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'
import { MemoryRecall, MemoryScopes, selectMemories } from '../src/modules/memories/index.ts'

async function fixture(context: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-memory-recall-'))
  const db = new EdenDatabase(':memory:', 'mon')
  const services = createServices(db, loadConfig({ EDEN_AGENT_RUNTIME_ORIGIN: 'mon', EDEN_AGENT_DATA_ROOT: root }))
  context.after(async () => {
    await Promise.all([services.sessions.close(), services.plugins.close(), services.companion.close(), services.mon.close()])
    services.questions.close(); db.close(); await rm(root, { recursive: true, force: true })
  })
  return { db, services }
}

test('production multi-actor recall and search stay in each acting character scope', async context => withAccount({ userId: 'recall-test', coreBaseUrl: 'http://localhost:40011', key: accountKey('http://localhost:40011', 'recall-test') }, async () => {
  const f = await fixture(context)
  const director = await recordedModel([{ text: '{"beats":[{"actorId":1},{"actorId":2}]}' }])
  const first = await recordedModel([{ tool: 'search_memories', input: {} }, { text: 'First public response' }])
  const second = await recordedModel([{ tool: 'search_memories', input: {} }, { text: 'Second public response' }])
  context.after(() => Promise.all([director.close(), first.close(), second.close()]))
  const session = f.services.repository.create('Private recall', [{ actorId: 1, characterId: 11 }, { actorId: 2, characterId: 22 }])
  f.services.models.bindActors(session.id, [
    { actorId: 1, characterId: 11, main: { model: first.config, entityId: 1, label: 'First' } },
    { actorId: 2, characterId: 22, main: { model: second.config, entityId: 2, label: 'Second' } },
  ], director.config)
  f.services.memories.create({ scopeType: 'agent_character', scopeKey: '11' }, 'FIRST_PRIVATE_MEMORY sharedtopic')
  f.services.memories.create({ scopeType: 'agent_character', scopeKey: '22' }, 'SECOND_PRIVATE_MEMORY sharedtopic')
  f.services.sessions.start(session.id, 'Both reply about sharedtopic')
  await f.services.sessions.waitForIdle(session.id)
  assert.equal(f.services.sessions.faultCount(), 0)
  assert.equal(first.requests.length, 2)
  assert.equal(second.requests.length, 2)
  assert.match(JSON.stringify(first.requests[0]), /FIRST_PRIVATE_MEMORY/)
  assert.match(JSON.stringify(second.requests[0]), /SECOND_PRIVATE_MEMORY/)
  assert.ok(!JSON.stringify(first.requests).includes('SECOND_PRIVATE_MEMORY sharedtopic'))
  assert.ok(!JSON.stringify(second.requests).includes('FIRST_PRIVATE_MEMORY sharedtopic'))
  assert.ok(!JSON.stringify(director.requests).includes('PRIVATE_MEMORY'))
  const messages = f.services.repository.events.messages(session.id, undefined, 100).items
  assert.ok(!JSON.stringify(messages).includes('PRIVATE_MEMORY'))
  assert.match(JSON.stringify(second.requests[1]), /First public response/)
}))

test('single-actor recall refreshes between turns and a storage failure blocks the next request', async context => withAccount({ userId: 'recall-test', coreBaseUrl: 'http://localhost:40011', key: accountKey('http://localhost:40011', 'recall-test') }, async () => {
  const f = await fixture(context)
  const model = await recordedModel([{ text: 'First response' }, { text: 'Second response' }])
  context.after(() => model.close())
  const session = f.services.repository.create('Refresh recall', [{ actorId: 1, characterId: 11 }])
  f.services.models.bind(session.id, { model: model.config, entityId: 1, label: 'Memory model' })
  const scope = { scopeType: 'agent_character' as const, scopeKey: '11' }
  const initial = f.services.memories.create(scope, 'REMEMBERED_MARKER tea')
  f.services.sessions.start(session.id, 'Tea please')
  await f.services.sessions.waitForIdle(session.id)
  assert.match(JSON.stringify(model.requests[0]), /REMEMBERED_MARKER/)
  f.services.memories.forget(scope, initial.id, initial.updatedAt)
  f.services.sessions.start(session.id, 'Tea again')
  await f.services.sessions.waitForIdle(session.id)
  assert.ok(!JSON.stringify(model.requests[1]).includes('REMEMBERED_MARKER'))
  f.db.connection.exec('ALTER TABLE memories RENAME TO broken_memories')
  f.services.sessions.start(session.id, 'Must not request a model')
  await f.services.sessions.waitForIdle(session.id)
  assert.equal(model.requests.length, 2)
  assert.equal(f.services.sessions.faultCount(), 1)
}))

test('recall prioritizes query fragments and bounds count and Unicode content without changing stored records', async context => withAccount({ userId: 'recall-test', coreBaseUrl: 'http://localhost:40011', key: accountKey('http://localhost:40011', 'recall-test') }, async () => {
  const f = await fixture(context)
  const scope = { scopeType: 'agent_character' as const, scopeKey: '11' }
  f.services.memories.create(scope, '用户偏好简洁回答 ' + '😀'.repeat(1400))
  for (let index = 0; index < 8; index++) f.services.memories.create(scope, `Other ${index} ` + '字'.repeat(1400))
  const candidates = f.services.memories.search(scope, '', 100)
  const saved = JSON.stringify(candidates)
  const selected = selectMemories(candidates, '请简洁一点')
  assert.match(selected[0]!.content, /简洁回答/)
  assert.ok(selected.length <= 5)
  assert.ok(selected.every(memory => Array.from(memory.content).length <= 1200))
  assert.equal(selected.length, 1)
  assert.equal(selected.reduce((total, memory) => total + Array.from(memory.content).length, 0), 1200)
  assert.deepEqual(selectMemories(candidates, ''), [])
  assert.deepEqual(selectMemories(candidates, 'unrelated'), [])
  assert.equal(JSON.stringify(candidates), saved)
}))

test('automatic BM25 finds older records before tools, preserves recent context and isolates sources', async context =>
  withAccount({ userId: 'recall-test', coreBaseUrl: 'http://localhost:40011', key: accountKey('http://localhost:40011', 'recall-test') }, async () => {
    const { db, services } = await fixture(context)
    const participants = [{ actorId: 1, characterId: 11 }]
    const session = services.repository.create('BM25', participants)
    const inputs = new InputRepository(db, services.repository.events)
    inputs.enqueue(session.id, 'Question', 'manual', { participants })
    const input = inputs.claim(session.id)!
    const scope = { scopeType: 'agent_character' as const, scopeKey: '11' }
    const memories = services.memories
    const cat = memories.create(scope, '家里养的猫叫栗子球。')
    memories.create(scope, '书房叫松风阁。')
    memories.create(scope, '每周五晚上喝无糖桂花乌龙。')
    memories.create(scope, '书房已失效', 'fact', '', { validUntil: 1 })
    memories.create({ ...scope, scopeKey: '22' }, '书房不属于我')
    for (let i = 1; i <= 103; i++) memories.create(scope, '旅行杂志第' + i + '期')
    let sent = ''
    const recall = new MemoryRecall(memories, new MemoryScopes(db), async (_, __, ___, body) => {
      sent = JSON.stringify(body)
      return { items: [{ id: 1, content: '置顶约定', kind: 'fact', core: true }] }
    })
    const prompt = (text: string) => recall.prompt(session.id, input.turnId, text, 1)
    assert.equal(await prompt('你好！'), '')
    assert.equal(await prompt(' Hello! '), '')
    assert.equal(sent, '')
    assert.match(await prompt('你好，我的猫叫什么？'), /栗子球/)
    const result = await prompt('我的猫叫什么？书房叫什么？周五喝什么？密码=synthetic_secret_091')
    assert.match(sent, /书房/)
    assert.doesNotMatch(sent, /synthetic_secret|松风阁/)
    for (const word of ['栗子球', '松风阁', '桂花乌龙', '置顶约定', '第103期']) assert.ok(result.includes(word), word)
    assert.doesNotMatch(result, /已失效|不属于我/)
    assert.equal(result.match(/栗子球/g)?.length, 1)
    assert.doesNotMatch(await prompt('unrelated'), /栗子球/)
    memories.forget(scope, cat.id, cat.updatedAt)
    assert.doesNotMatch(await prompt('猫'), /栗子球/)
    inputs.finish(input)
  }))

test('BM25 favors rare terms and concise evidence over repeated filler', async context =>
  withAccount({ userId: 'recall-test', coreBaseUrl: 'http://localhost:40011', key: accountKey('http://localhost:40011', 'recall-test') }, async () => {
    const { services } = await fixture(context)
    const scope = { scopeType: 'agent_character' as const, scopeKey: '11' }
    const rare = services.memories.create(scope, 'ESP32')
    const short = services.memories.create(scope, 'sensor')
    const long = services.memories.create(scope, 'sensor ' + 'other '.repeat(80))
    for (let i = 0; i < 10; i++) services.memories.create(scope, 'sensor sensor sensor ' + i)
    const rows = services.memories.recallCandidates(scope)
    assert.equal(selectMemories(rows, 'ｅｓｐ３２ sensor')[0]!.id, rare.id)
    assert.equal(selectMemories([long, short], 'sensor')[0]!.id, short.id)
  }))
