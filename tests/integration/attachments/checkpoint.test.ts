import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { randomUUID } from 'node:crypto'
import { EdenDatabase } from '@eden/store'
import type { RuntimeCheckpoint } from '@eden/api'
import { BlobRepository, BlobService } from '../../../src/modules/blobs/index.ts'
import { AttachmentCheckpoint } from '../../../src/modules/attachments/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { ActorCheckpointRepository } from '../../../src/modules/actors/checkpoint-repository.ts'
import { MessageDeletion } from '../../../src/modules/sessions/message-deletion.ts'
import { attachmentFixture } from './fixture.ts'

function storedEntries(database: EdenDatabase, sessionId: string, actorId = '') {
  return database.connection.prepare('SELECT entry_json FROM checkpoint_entries WHERE session_id=? AND actor_id=? ORDER BY position')
    .all(sessionId, actorId).map(row => String(row.entry_json)).join('\n')
}

test('main and actor checkpoints persist image references, restore after database reopen, and reject substituted bytes', async t => {
  const f = await attachmentFixture(t), session = f.repository.create('durable images')
  const png = await sharp({ create: { width: 3, height: 2, channels: 3, background: 'blue' } }).png().toBuffer()
  const image = { type: 'image', data: png.toString('base64'), mimeType: 'image/png' }
  const snapshot: RuntimeCheckpoint = { format: 'eden.pi-harness.v1', runtimeVersion: '0.82.0', sessionId: session.id,
    createdAt: new Date(0).toISOString(), entries: [{ type: 'message', id: 'image-input', parentId: null,
      timestamp: new Date(0).toISOString(), message: { role: 'user', timestamp: 0, content: [{ type: 'text', text: 'look' }, image] } }] }
  f.repository.saveCheckpoint(snapshot, randomUUID())
  new ActorCheckpointRepository(f.repository).save(session.id, 3, randomUUID(), snapshot)
  for (const actorId of ['', '3']) {
    const stored = storedEntries(f.database, session.id, actorId)
    assert.match(stored, /eden.blob-image.v1/); assert.ok(!stored.includes(image.data))
  }
  const reopened = new EdenDatabase(f.filename, 'local')
  try {
    const blobs = new BlobService(path.join(f.root, 'blobs'), new BlobRepository(reopened))
    const repository = new SessionRepository(reopened, 'local'); repository.useAttachmentStorage(new AttachmentCheckpoint(blobs))
    assert.deepEqual(repository.checkpoint(session.id), snapshot)
    assert.deepEqual(new ActorCheckpointRepository(repository).read(session.id, 3), snapshot)
    const info = reopened.connection.prepare('SELECT sha256,byte_length FROM blobs').get()!
    await writeFile(path.join(f.root, 'blobs', String(info.sha256).slice(0, 2), String(info.sha256)), Buffer.alloc(Number(info.byte_length)))
    assert.throws(() => repository.checkpoint(session.id), /检查点读取失败|integrity/)
  } finally { reopened.close() }
})

test('legacy inline images convert on next commit; retained tails and transient inputs use refs without interpreting opaque data', async t => {
  const f = await attachmentFixture(t), session = f.repository.create('legacy')
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: 'green' } }).png().toBuffer()
  const image = { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' }
  const message = { role: 'user', timestamp: 0, content: [image] }
  const snapshot: RuntimeCheckpoint = { format: 'eden.pi-harness.v1', runtimeVersion: '0.82.0', sessionId: session.id,
    createdAt: new Date(0).toISOString(), entries: [
      { type: 'message', id: 'one', parentId: null, timestamp: new Date(0).toISOString(), message },
      { type: 'compaction', id: 'two', parentId: 'one', timestamp: new Date(1).toISOString(), summary: 'summary', tokensBefore: 20, retainedTail: [message], modelResultBoundary: 1 },
      { type: 'custom', customType: 'eden.transient_input', id: 'three', parentId: 'two', timestamp: new Date(2).toISOString(), data: { message } },
      { type: 'custom', customType: 'opaque', id: 'four', parentId: 'three', timestamp: new Date(3).toISOString(), data: { type: 'image', data: 'not-an-image' } },
    ] }
  f.database.connection.prepare('INSERT INTO runtime_checkpoints VALUES(?,?,?)').run(session.id, JSON.stringify(snapshot), 0)
  assert.deepEqual(f.repository.checkpoint(session.id), snapshot)
  f.repository.saveCheckpoint(f.repository.checkpoint(session.id)!, randomUUID())
  const stored = storedEntries(f.database, session.id)
  assert.ok(!stored.includes(image.data)); assert.match(stored, /not-an-image/)
  assert.deepEqual(f.repository.checkpoint(session.id), snapshot)
  assert.equal(f.database.connection.prepare('SELECT COUNT(*) AS n FROM blobs').get()!.n, 1)
})

test('deleting an assistant response keeps user image refs and commits inside the deletion owner transaction', async t => {
  const f = await attachmentFixture(t), session = f.repository.create('delete reply'), turnId = randomUUID()
  const bytes = await sharp({ create: { width: 2, height: 1, channels: 3, background: 'red' } }).png().toBuffer()
  const image = { type: 'image', data: bytes.toString('base64'), mimeType: 'image/png' }
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
  const answer = { role: 'assistant', timestamp: 1, content: [{ type: 'text', text: 'red image' }], api: 'openai-completions',
    provider: 'fixture', model: 'fixture', stopReason: 'stop', usage }
  const snapshot: RuntimeCheckpoint = { format: 'eden.pi-harness.v1', runtimeVersion: '0.82.0', sessionId: session.id,
    createdAt: new Date(0).toISOString(), entries: [
      { type: 'message', id: 'picture', parentId: null, timestamp: new Date(0).toISOString(), message: { role: 'user', timestamp: 0, content: [image] } },
      { type: 'message', id: 'reply', parentId: 'picture', timestamp: new Date(1).toISOString(), message: answer },
    ] }
  f.repository.saveCheckpoint(snapshot, turnId)
  f.repository.events.append(session.id, turnId, 'agent.message_end', { messageId: 'answer', contextEntryId: 'reply', message: answer })
  new MessageDeletion(f.repository).remove(session.id, 'answer')
  const stored = storedEntries(f.database, session.id)
  assert.ok(!stored.includes('red image')); assert.ok(!stored.includes(image.data)); assert.match(stored, /eden.blob-image.v1/)
  assert.ok(JSON.stringify(f.repository.checkpoint(session.id)).includes(image.data))
})
