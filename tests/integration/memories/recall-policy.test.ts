import test from 'node:test'
import assert from 'node:assert/strict'
import { EdenDatabase } from '@eden/store'
import { withAccount, accountKey } from '../../../src/modules/accounts/index.ts'
import { MemoryRepository, MemoryRecall, MemoryScopes } from '../../../src/modules/memories/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'
import type { CharacterBank } from '../../../src/modules/memories/character-bank.ts'

const account = (id: string) => ({ userId: id, coreBaseUrl: 'http://localhost:40011', key: accountKey('http://localhost:40011', id) })
const scope = { scopeType: 'agent_character' as const, scopeKey: '11' }

test('a roster change during recall discards the shared result even when the acting character stays', async context => withAccount(account('first'), async () => {
  const f = fixture(context)
  let calls = 0
  const recall = f.recall(async () => {
    calls++
    f.db.connection.prepare(`UPDATE inputs SET metadata_json=json_set(metadata_json,'$.participants[#]',
      json_object('actorId',2,'characterId',22)) WHERE turn_id=?`).run(f.input.turnId)
    return { items:[{id:9,content:'single actor only',kind:'fact',core:true}] }
  })
  assert.equal(await recall.prompt(f.session.id,f.input.turnId,'query',1),'')
  assert.equal(await recall.prompt(f.session.id,f.input.turnId,'query',1),'')
  assert.equal(calls,1)
}))

test('same text occupies one prompt slot while private and shared IDs stay independent', async context => withAccount(account('first'), async () => {
  const f = fixture(context)
  const privateRow = f.memories.create(scope, 'same fact')
  f.memories.create(scope, 'private detail')
  const recall = f.recall(async () => ({items:[{id:88,content:'same fact',kind:'fact',core:true}]}))
  const prompt = await recall.prompt(f.session.id, f.input.turnId, 'query')
  assert.equal(prompt.split('same fact').length,2)
  assert.match(prompt,/"id":88/)
  assert.match(prompt,/private detail/)
  assert.equal(f.memories.read(scope,privateRow.id).content,'same fact')
}))

function fixture(context: test.TestContext) {
  const db = new EdenDatabase(':memory:', 'mon')
  context.after(() => db.close())
  const sessions = new SessionRepository(db, 'mon'), memories = new MemoryRepository(db)
  const session = sessions.create('fixture', [{ actorId: 1, characterId: 11 }])
  const inputs = new InputRepository(db, sessions.events)
  inputs.enqueue(session.id, 'query', 'fixture', { participants: session.participants })
  const input = inputs.claim(session.id)!
  const recall = (retrieve?: CharacterBank) => new MemoryRecall(memories, new MemoryScopes(db), retrieve)
  return { db, sessions, session, memories, input, recall }
}

test('recent overview excludes expired and foreign rows, old content stays searchable', async context => withAccount(account('first'), async () => {
  const f = fixture(context)
  const old = f.memories.create(scope, '背景。'.repeat(800) + '用户不吃辣。')
  for (let index = 0; index < 105; index++) f.memories.create(scope, `noise ${index}`)
  f.memories.create(scope, 'expired', 'fact', '', { validUntil: Date.now() - 1000 })
  f.memories.create(scope, 'invalid expiry', 'fact', '', { validUntil: 'invalid' })
  f.memories.create({ ...scope, scopeKey: '22' }, 'other character')
  await withAccount(account('second'), async () => { f.memories.create(scope, 'other account') })
  const result = await f.recall().prompt(f.session.id, f.input.turnId, '晚餐')
  assert.match(result, /noise 104/)
  assert.doesNotMatch(result, /expired|invalid expiry|other|背景/)
  assert.equal(f.memories.search(scope, '用户不吃辣')[0]?.id, old.id)
  assert.match(f.memories.read(scope, old.id).content, /背景/)
}))

test('changed and deleted candidates are rejected after asynchronous retrieval', async context => withAccount(account('first'), async () => {
  const f = fixture(context)
  const changed = f.memories.create(scope, 'old content'), removed = f.memories.create(scope, 'deleted content')
  const result = await f.recall(async () => {
    f.memories.update(scope, changed.id, changed.updatedAt, 'new content')
    f.memories.forget(scope, removed.id, removed.updatedAt)
    return { items: [] }
  }).prompt(f.session.id, f.input.turnId, 'query')
  assert.match(result, /new content/)
  assert.doesNotMatch(result, /old content|deleted content/)
}))

test('shared outage keeps local overview and cancellation propagates', async context => withAccount(account('first'), async () => {
  const f = fixture(context)
  f.memories.create(scope, 'local only')
  const recall = f.recall(async () => { throw new Error('offline') })
  assert.match(await recall.prompt(f.session.id, f.input.turnId, 'query'), /local only/)
  await assert.rejects(recall.prompt(f.session.id, f.input.turnId, 'query', undefined, AbortSignal.abort()))
}))
