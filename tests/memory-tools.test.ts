import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { loadConfig } from '../src/bootstrap/config.ts'
import { createServices } from '../src/bootstrap/services.ts'
import { MemoryScopes, memoryTools } from '../src/modules/memories/index.ts'
import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'

async function fixture(context: test.TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-memory-tools-'))
  const db = new EdenDatabase(':memory:', 'local')
  const model = await recordedModel([{ tool: 'remember_memory', input: { content: 'User prefers tea', kind: 'preference' } },
    { tool: 'search_memories', input: {} }, { text: 'Finished memory request' }])
  const services = createServices(db, { ...loadConfig({ EDEN_AGENT_DATA_ROOT: root }), model: model.config })
  services.permissions.setAutomaticMemory(false)
  context.after(async () => {
    await Promise.all([services.sessions.close(), services.plugins.close(), services.companion.close(), services.mon.close()])
    services.questions.close(); db.close(); await model.close(); await rm(root, { recursive: true, force: true })
  })
  return { db, model, services }
}

for (const allowed of [true, false]) {
  test(`production remember_memory ${allowed ? 'commits after approval' : 'leaves no memory after denial'}`, async context => {
    const f = await fixture(context)
    const scope = { scopeType: 'agent_character' as const, scopeKey: '7' }
    const session = f.services.repository.create('Memory', [{ actorId: 1, characterId: 7 }])
    let approvals = 0
    f.services.repository.events.subscribe(event => {
      if (event.kind !== 'permission.requested') return
      const request = f.services.permissions.list(session.id).find(item => item.state === 'pending')!
      approvals++
      assert.equal(request.capability, 'memory.write')
      assert.match(request.resource, /character:7/)
      assert.equal(f.services.memories.search(scope).length, 0)
      f.services.permissions.resolve(request.id, allowed)
    })
    f.services.sessions.start(session.id, 'Remember my preference')
    await f.services.sessions.waitForIdle(session.id)
    assert.equal(approvals, 1)
    const input = f.db.connection.prepare('SELECT id FROM inputs WHERE session_id=?').get(session.id)!
    assert.deepEqual(f.services.memoryExtractions.jobs.scheduleInput(String(input.id)), [])
    assert.equal(f.services.sessions.faultCount(), 0)
    const memories = f.services.memories.search(scope)
    assert.equal(memories.length, allowed ? 1 : 0)
    if (allowed) {
      assert.equal(memories[0]?.sourceSessionId, session.id)
      assert.equal(memories[0]?.content, 'User prefers tea')
      const messages = f.model.requests[2]!.messages as { role: string; content: string }[]
      const result = JSON.parse(messages.filter(message => message.role === 'tool').at(-1)!.content)
      assert.equal(result[0].content, 'User prefers tea')
      assert.equal('scopeKey' in result[0], false)
      assert.equal('sourceSessionId' in result[0], false)
    }
  })
}

test('memory tools use the actual actor scope, enforce subagent read-only access and reject changes during approval', async context => {
  const f = await fixture(context)
  const participants = [{ actorId: 1, characterId: 11 }, { actorId: 2, profile: { character: { id: 22 } } }]
  const session = f.services.repository.create('Actor scopes', participants)
  const inputs = new InputRepository(f.db, f.services.repository.events)
  inputs.enqueue(session.id, 'Scoped memory', 'manual', { participants })
  const input = inputs.claim(session.id)!
  const scopes = new MemoryScopes(f.db)
  assert.throws(() => scopes.current(session.id, input.turnId), /actor identity/)
  assert.equal(scopes.current(session.id, input.turnId, 2).scopeKey, '22')
  const scope = { scopeType: 'agent_character' as const, scopeKey: '22' }
  const initial = f.services.memories.create(scope, 'Original')
  const make = (actorId: number, agentPath = '/root') => memoryTools(f.services.memories, scopes, f.services.permissions,
    { sessionId: session.id, turnId: input.turnId, actorId, agentPath })
  const execute = (tools: ReturnType<typeof make>, name: string, args: Record<string, unknown>) => tools.find(tool => tool.name === name)!.execute(args,
    { callId: 'memory-call', signal: new AbortController().signal })
  assert.deepEqual(await execute(make(1), 'search_memories', {}), [])
  assert.equal((await execute(make(2, '/root/child'), 'search_memories', {}) as unknown[]).length, 1)
  await assert.rejects(execute(make(2, '/root/child'), 'forget_memory', { id: initial.id }), /子智能体/)
  await assert.rejects(execute(make(1), 'forget_memory', { id: initial.id }), /scope/)
  f.services.repository.events.subscribe(event => {
    if (event.kind !== 'permission.requested') return
    const request = f.services.permissions.list(session.id).find(item => item.state === 'pending')!
    f.services.memories.update(scope, initial.id, initial.updatedAt, 'Concurrent correction')
    f.services.permissions.resolve(request.id, true)
  })
  await assert.rejects(execute(make(2), 'update_memory', { id: initial.id, content: 'Stale correction' }), /changed/)
  assert.equal(f.services.memories.read(scope, initial.id).content, 'Concurrent correction')
  inputs.finish(input)
  await assert.rejects(execute(make(2), 'search_memories', {}), /active input/)
})

test('shared write requires approval, does not duplicate the local record, and recalls with no local candidates', async context => {
  const { MemoryRecall } = await import('../src/modules/memories/index.ts')
  const f = await fixture(context)
  const participants = [{ actorId: 1, characterId: 11 }]
  const session = f.services.repository.create('Shared memory', participants)
  const inputs = new InputRepository(f.db, f.services.repository.events)
  inputs.enqueue(session.id, 'Remember this', 'manual', { participants })
  const input = inputs.claim(session.id)!
  const scopes = new MemoryScopes(f.db)
  let approved = false
  f.services.repository.events.subscribe(event => {
    if (event.kind !== 'permission.requested') return
    const request = f.services.permissions.list(session.id).find(item => item.state === 'pending')!
    approved = true
    f.services.permissions.resolve(request.id, true)
  })
  const tools = memoryTools(f.services.memories, scopes, f.services.permissions,
    { sessionId: session.id, turnId: input.turnId, actorId: 1 },
    async (_, actor, key, body) => {
      assert.ok(approved)
      assert.equal(actor, 1)
      assert.equal(key, '11')
      if ((body as {action: string}).action === 'lookup') {
        assert.deepEqual(body, { action: 'lookup', id: 42, query: '', offset: 0, limit: 20 })
        return { items: [{ id: 42, content: 'tea details', kind: 'preference', core: true, updated: '2026-01-01' }] }
      }
      assert.deepEqual(body, { action: 'save', items: [{ kind: 'preference', content: 'likes tea', confidence: 1 }] })
      return { ids: [42] }
    })
  const result = await tools.find(tool => tool.name === 'remember_memory')!.execute(
    { content: 'likes tea', kind: 'preference' }, { callId: 'proposal', signal: new AbortController().signal })
  assert.deepEqual(result, { id: 42, shared: true, content: 'likes tea', kind: 'preference' })
  assert.equal(f.services.memories.recallCandidates(scopes.current(session.id, input.turnId)).length, 0)
  const detail = await tools.find(tool => tool.name === 'search_memories')!.execute(
    { shared: true, recordId: 42 }, { callId: 'lookup', signal: new AbortController().signal })
  assert.ok(Array.isArray(detail))
  assert.match(JSON.stringify(detail), /tea details/)
  const recall = new MemoryRecall(f.services.memories, scopes,
    async () => ({ items: [{ kind: 'preference', content: 'likes tea', core: true }] }))
  assert.match(await recall.prompt(session.id, input.turnId, 'drink?', 1), /likes tea/)
  inputs.finish(input)
})

test('automatic memory is independent of takeover and never bypasses deletion', async context => {
  const f = await fixture(context)
  const { permissions, repository } = f.services
  const session = repository.create('Policy', [{ actorId: 1, characterId: 7 }])
  const ask = (action: string, resource = 'character:7:memory:new') => permissions.request({
    sessionId: session.id, turnId: crypto.randomUUID(), callId: crypto.randomUUID(), signal: new AbortController().signal,
  }, 'memory.write', resource, { action })
  permissions.setAutomaticMemory(true)
  await ask('remember_memory')
  await ask('update_memory', 'character:7:memory:shared:2')
  assert.deepEqual(permissions.list().map(r => r.state), ['allowed', 'allowed'])
  permissions.setMode('takeover')
  for (const action of ['forget_memory', 'remember_memory', 'update_memory']) {
    const request = ask(action)
    const pending = permissions.list().find(r => r.state === 'pending')!
    assert.ok(pending)
    assert.throws(() => permissions.resolve(pending.id, true, 'denied', true), /仅允许本次/)
    permissions.resolve(pending.id, false)
    await assert.rejects(request, /denied/)
    permissions.setAutomaticMemory(false)
  }
})

test('default writes succeed silently and rejecting deletion in takeover keeps the record', async context => {
  const f = await fixture(context)
  const { permissions, repository, memories } = f.services
  permissions.setAutomaticMemory(true)
  const participants = [{ actorId: 1, characterId: 7 }]
  const session = repository.create('Confirm deletion', participants)
  const inputs = new InputRepository(f.db, repository.events)
  inputs.enqueue(session.id, 'Remember', 'manual', { participants })
  const input = inputs.claim(session.id)!
  const tools = memoryTools(memories, new MemoryScopes(f.db), permissions,
    { sessionId: session.id, turnId: input.turnId, actorId: 1 })
  const execute = (name: string, args: Record<string, unknown>) => tools.find(tool => tool.name === name)!
    .execute(args, { callId: name, signal: new AbortController().signal })
  const scope = { scopeType: 'agent_character' as const, scopeKey: '7' }
  let prompts = 0
  repository.events.subscribe(event => {
    if (event.kind !== 'permission.requested') return
    prompts++
    permissions.resolve(permissions.list(session.id).find(row => row.state === 'pending')!.id, false)
  })
  await execute('remember_memory', { content: 'Green tea' })
  const id = memories.search(scope)[0]!.id
  await execute('update_memory', { id, content: 'Black tea' })
  assert.equal(prompts, 0)
  permissions.setMode('takeover')
  await assert.rejects(execute('forget_memory', { id }), /denied/)
  assert.equal(prompts, 1)
  assert.equal(memories.read(scope, id).content, 'Black tea')
  inputs.finish(input)
})
