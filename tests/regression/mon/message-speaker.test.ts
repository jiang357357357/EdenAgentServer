import test from 'node:test'
import assert from 'node:assert/strict'
import { MonClient } from '@eden/integrations'
import { actorMessage } from '../../../src/modules/actors/message-context.ts'
import type { DirectorPlan, JsonValue } from '@eden/api'
import { fixture } from './sync-worker-fixture.ts'

const cast = [{ actorId: 11, characterId: 101 }, { actorId: 22, characterId: 202 }]
function delivered(f: ReturnType<typeof fixture>) {
  return f.calls.filter(call => call.path.endsWith('/messages/')).map(call => call.body as {
    external_message_id: string; speaker_assistant: number | null; speaker_character: number | null
    message_payload: { info: { speaker: { actorId: number; characterID: number } | null } }
  })
}

test('same-turn companion replies keep each actor in both Core fields and info, including after reordered participants', async t => {
  const f = fixture(t)
  const { id } = f.create(cast)
  const turn = crypto.randomUUID()
  const plan: DirectorPlan = { planID: crypto.randomUUID(), source: 'model',
    scene: { domain: 'social', interactionType: 'conversation', confidence: 1, summary: 'fixture' },
    execution: { mode: 'ensemble', leadActorId: 11, observationStrategy: 'none' },
    beats: cast.map(actor => ({ actorId: actor.actorId, speechAct: 'respond', addressTo: 'user', intent: 'respond' })) }
  for (const [index, actor] of cast.entries()) {
    const message = { role: 'assistant', content: [{ type: 'text', text: 'reply' }] }
    const payload = actorMessage({ messageId: crypto.randomUUID(), message }, actor, plan, index)
    f.sessions.events.append(id, turn, 'agent.message_end', payload)
  }
  f.sessions.setMetadata(id, [...cast].reverse())
  await f.worker.syncPending()
  const replies = delivered(f)
  assert.equal(replies.length, 2)
  for (const [index, actor] of cast.entries()) {
    const body = replies[index]!
    assert.equal(body.speaker_assistant, actor.actorId)
    assert.equal(body.speaker_character, actor.characterId)
    assert.deepEqual(body.message_payload.info.speaker, { actorId: actor.actorId, characterID: actor.characterId })
  }
})

test('missing speakers resolve from the executing actor, turn snapshot or the historical single participant only', async t => {
  const f = fixture(t)
  const { id } = f.create(cast)
  const append = (turn: string, extra: Record<string, JsonValue> = {}) => f.sessions.events.append(id, turn, 'agent.message_end',
    { messageId: crypto.randomUUID(), message: { role: 'assistant', content: [] }, ...extra })
  append(crypto.randomUUID(), { actor: { actorId: '22' } })
  const turn = crypto.randomUUID()
  const inputId = crypto.randomUUID()
  f.database.connection.prepare(`INSERT INTO inputs(id,session_id,turn_id,idempotency_key,text,created_at,metadata_json)
    VALUES(?,?,?,'fixture','',?,?)`).run(inputId, id, turn, Date.now(), JSON.stringify({ participants: [cast[1]] }))
  f.sessions.events.append(id, turn, 'turn.started', { inputId })
  f.sessions.setMetadata(id, [cast[0]!])
  append(turn)
  append(crypto.randomUUID())
  f.sessions.setMetadata(id, [...cast].reverse())
  f.sessions.events.append(id, null, 'agent.message_end', { messageId: 'user', message: { role: 'user', content: [] } })
  await f.worker.syncPending()
  assert.deepEqual(delivered(f).map(m => [m.speaker_assistant, m.speaker_character]), [[22, 202], [22, 202], [11, 101], [null, null]])
  const cursor = f.progress(id).after_seq
  append(crypto.randomUUID())
  await f.worker.syncPending()
  assert.equal(delivered(f).length, 4)
  assert.equal(f.progress(id).after_seq, cursor)
  assert.equal(f.progress(id).retry_at, -1)
  assert.match(String(f.progress(id).error), /发言者/)
})

test('an unconfirmed pre-upgrade outbox retry repairs only the stale attribution and keeps its receipt ID', async t => {
  const f = fixture(t)
  const { id } = f.create(cast)
  const speaker = { actorId: 22, characterID: 202 }
  f.sessions.events.append(id, crypto.randomUUID(), 'agent.message_end', {
    messageId: 'same-message', message: { role: 'assistant', speaker, content: [{ type: 'text', text: 'original' }] },
  })
  const fail = t.mock.method(MonClient.prototype, 'post', async (url: string) => {
    if (url.endsWith('/messages/')) throw new Error('response lost')
    return { id: 17 }
  })
  await f.worker.syncPending()
  fail.mock.restore()
  const db = f.database.connection
  const read = () => db.prepare("SELECT id,state,payload_json FROM mon_projection_outbox WHERE kind='message'").get()!
  const before = read()
  assert.equal(before.state, 'unknown')
  const legacy = JSON.parse(String(before.payload_json))
  legacy.speaker_assistant = 11
  legacy.speaker_character = 101
  legacy.message_payload.info.speaker = { actorId: 11, characterID: 101 }
  legacy.message_payload.parts = [{ type: 'text', text: 'saved' }]
  db.prepare('UPDATE mon_projection_outbox SET payload_json=? WHERE id=?').run(JSON.stringify(legacy), before.id!)
  const deadline = Number(f.progress(id).retry_at)
  t.mock.method(Date, 'now', () => deadline)
  await f.worker.syncPending()
  const after = read()
  assert.equal(after.id, before.id)
  assert.equal(after.state, 'applied')
  const reply = delivered(f)[0]!
  assert.equal(reply.speaker_assistant, 22)
  assert.equal(reply.speaker_character, 202)
  assert.deepEqual(reply.message_payload.info.speaker, speaker)
  assert.deepEqual(JSON.parse(String(after.payload_json)).message_payload.parts, legacy.message_payload.parts)
  assert.equal(db.prepare('SELECT attempts FROM mon_projection_attempts WHERE id=?').get(before.id!)?.attempts, 2)
})
