import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { toJson } from '@eden/api'
import { attachmentFixture } from './fixture.ts'

test('history survives more than 32 intervening inputs, paginates attachments, and excludes cancelled sources and other sessions', async t => {
  const f = await attachmentFixture(t), session = f.repository.create('file history')
  const one = await f.blobs.put(Buffer.from('one'), 'text/plain'), two = await f.blobs.put(Buffer.from('two'), 'text/plain')
  const snapshots = await f.attachments.snapshot([one, two].map(x => ({ blobId: x.id, mime: x.mime })))
  f.inputs.enqueue(session.id, 'files', randomUUID(), toJson({ attachments: snapshots }))
  f.inputs.finish(f.inputs.claim(session.id)!)
  for (let index = 0; index < 40; index++) { f.inputs.enqueue(session.id, 'continue', randomUUID(), {}); f.inputs.finish(f.inputs.claim(session.id)!) }
  f.inputs.enqueue(session.id, 'read history', randomUUID(), {}); const current = f.inputs.claim(session.id)!
  const first = f.catalog.history(session.id, current.turnId, undefined, 0, 1)
  assert.equal(first.attachments[0]!.blobId, one.id); assert.equal(first.nextOffset, 1)
  assert.equal(f.catalog.history(session.id, current.turnId, undefined, 1, 1).attachments[0]!.blobId, two.id)
  assert.equal(f.catalog.resolve(session.id, current.turnId, two.id).blobId, two.id)
  assert.throws(() => f.catalog.resolve(f.repository.create('other').id, current.turnId, two.id), /active input/)
  f.database.connection.prepare("UPDATE inputs SET state='cancelled' WHERE session_id=? AND text='files'").run(session.id)
  assert.throws(() => f.catalog.resolve(session.id, current.turnId, one.id), /不存在/)
  f.inputs.finish(current)
  assert.throws(() => f.catalog.history(session.id, current.turnId), /active input/)
})

test('history is scoped to author, channel audience and acting character rather than Blob ownership alone', async t => {
  const f = await attachmentFixture(t), session = f.repository.create('role history')
  const info = await f.blobs.put(Buffer.from('private author data'), 'text/plain')
  const snapshots = await f.attachments.snapshot([{ blobId: info.id, mime: info.mime }])
  const base = { sourceChannel: 'douyin', channelContext: { kind: 'group', senderId: 'alice' }, participants: [{ assistantId: 1, characterId: 2 }] }
  const accept = (metadata: unknown) => { f.inputs.enqueue(session.id, 'input', randomUUID(), toJson(metadata)); return f.inputs.claim(session.id)! }
  const original = accept({ ...base, attachments: snapshots }); f.inputs.finish(original)
  for (const metadata of [base, { ...base, channelContext: { kind: 'group', senderId: 'bob' } },
    { ...base, participants: [{ assistantId: 1, characterId: 3 }] }]) {
    const current = accept(metadata), page = f.catalog.history(session.id, current.turnId, 1)
    assert.equal(page.attachments.length, metadata === base ? 1 : 0)
    f.inputs.finish(current)
  }
  const foreign = accept({ ...base, channelContext: { kind: 'private', senderId: 'alice' } })
  assert.throws(() => f.catalog.resolve(session.id, foreign.turnId, info.id, 1), /不存在/)
  f.inputs.finish(foreign)
  const queued = accept({ ...base, attachments: snapshots }); f.database.connection.prepare("UPDATE inputs SET state='queued' WHERE id=?").run(queued.id)
  assert.throws(() => f.catalog.history(session.id, queued.turnId, 1), /active input/)
})
