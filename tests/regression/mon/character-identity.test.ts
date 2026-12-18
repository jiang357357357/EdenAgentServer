import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { modelSelectionTargetSchema, sessionCreateSchema } from '@eden/api'
import { EdenDatabase, parseStoredIdentity } from '@eden/store'
import { ModelBindingRepository } from '../../../src/modules/models/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { selectionTarget } from '../../../src/modules/mon/selection-target.ts'

test('new participants derive their actor key from a unique character, and old identity fields are rejected', () => {
  const parse = (participants: unknown[]) => sessionCreateSchema.parse({ participants }).participants
  const local = { characterId: -1, profile: { character: { id: -1 } } }
  assert.deepEqual(parse([local]), [{ ...local, actorId: -1 }])
  assert.throws(() => parse([{ characterId: 0 }]))
  assert.deepEqual(parse([{ characterId: 42 }]), [{ characterId: 42, actorId: 42 }])
  assert.deepEqual(parse([{ characterId: 42, actorId: 7 }]), [{ characterId: 42, actorId: 42 }])
  assert.throws(() => parse([{ assistantId: 7, characterId: 42 }]))
  assert.throws(() => parse([{ characterId: 42, profile: { character: { id: 7 } } }]))
  assert.throws(() => parse([{ characterId: 42 }, { characterId: '42' }]))
  assert.throws(() => modelSelectionTargetSchema.parse({ kind: 'actor', assistantId: 7 }))
})

test('reading a pre-upgrade session preserves swapped actors, bindings, message content and model heads', t => {
  const db = new EdenDatabase(':memory:', 'mon')
  t.after(() => db.close())
  const sessions = new SessionRepository(db, 'mon')
  const legacy = [{ assistantId: 7, characterId: 42, assistantName: 'A' }, { assistantId: 42, characterId: 9 }]
  const id = sessions.create('legacy', legacy).id
  const saved = sessions.read(id).participants
  assert.deepEqual(saved, [{ actorId: 7, characterId: 42, actorName: 'A' }, { actorId: 42, characterId: 9 }])
  assert.deepEqual(selectionTarget({ kind: 'actor', actorId: 7 }, id, saved), { characterId: 42, forceCharacter: true })
  const model = { provider: 'test', id: 'fake', baseUrl: 'https://fixture.invalid', contextWindow: 100, maxTokens: 10 }
  const actors = legacy.map(({ assistantId, characterId }) => ({ assistantId, characterId, vision: null,
    main: { entityId: characterId, label: 'test', model } }))
  db.connection.prepare('INSERT INTO model_bindings(session_key,participants_json,snapshot_json,updated_at,operation_cursor) VALUES(?,?,?,?,?)')
    .run(id, JSON.stringify(legacy), JSON.stringify({ mode: 'multi', director: null, actors }), 0, 0)
  const snapshot = new ModelBindingRepository(db).read(id)
  assert.ok(snapshot?.mode === 'multi')
  assert.deepEqual(snapshot.actors.map(a => [a.actorId, a.characterId]), [[7, 42], [42, 9]])
  const turn = randomUUID()
  sessions.events.append(id, turn, 'model.request', { actor: { assistantID: 7 }, contextEstimate: { used: 14 } })
  sessions.events.append(id, turn, 'model.request', { actor: { actorId: 42 }, contextEstimate: { used: 20 } })
  assert.deepEqual(sessions.events.latestActorContextEstimate(id, 7), { used: 14 })
  sessions.events.append(id, turn, 'model.request', { actor: { actorId: 7 }, contextEstimate: { used: 23 } })
  assert.deepEqual(sessions.events.latestActorContextEstimate(id, 7), { used: 23 })
  assert.deepEqual(sessions.events.latestActorContextEstimate(id, 42), { used: 20 })
  const content = [{ type: 'toolCall', arguments: { assistantId: 'literal' } }]
  sessions.events.append(id, turn, 'agent.message_end', { actor: { assistantID: 7 },
    message: { role: 'assistant', speaker: { assistantID: 7, characterID: 42 }, content } })
  assert.deepEqual(sessions.events.list(id).at(-1)?.payload, { actor: { actorId: 7 },
    message: { role: 'assistant', speaker: { actorId: 7, characterID: 42 }, content } })
  const next = sessions.rosterForChange(id, [{ characterId: 9 }, { characterId: 42 }, { characterId: 7 }])
  assert.deepEqual(next, [{ actorId: 42, characterId: 9 }, { actorId: 7, characterId: 42 },
    { actorId: 'character-7', characterId: 7 }])
  sessions.setMetadata(id, next)
  assert.deepEqual(sessions.rosterForChange(id, [{ characterId: 7 }]), [next[2]])
  assert.throws(() => parseStoredIdentity('{"actorId":1,"assistantId":2}'), /Conflicting/)
})
