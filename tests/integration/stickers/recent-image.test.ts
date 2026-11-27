import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { recordedModel } from '@eden/runtime-pi/testing'
import { toJson } from '@eden/api'
import type { JsonValue } from '@eden/api'
import { AttachmentRepository } from '../../../src/modules/attachments/index.ts'
import { restoreTurnInputContext } from '../../../src/foundation/turn-input-context.ts'
import { stickerFixture, metadata, gif } from './fixture.ts'

test('a text follow-up saves the previous completed image through the real tool runtime without URLs or a local server', { timeout: 30000 }, async t => {
  const f = await stickerFixture('douyin'); t.after(f.close); f.inputs.finish(f.input)
  const model = await recordedModel([{ tool: 'remember_character_sticker', input: { ...metadata, source: 'last_image' } }, { text: '已收藏。' }])
  t.after(() => model.close()); t.mock.method(f.models, 'resolve', () => model.config)
  const context = restoreTurnInputContext(f.input.metadata as Record<string, JsonValue>)
  f.sessions.start(f.session.id, '保存刚才那张表情', randomUUID(), undefined, 'prompt', context)
  await f.sessions.waitForIdle(f.session.id)
  assert.equal(f.sessions.faultCount(), 0); assert.equal(f.uploaded.length, 1)
  assert.deepEqual(Buffer.from(await (f.uploaded[0]!.get('image') as File).arrayBuffer()), gif)
  assert.ok(!f.requests.some(r => r.path === '/image.gif'))
  const tools = f.database.connection.prepare("SELECT tool_name,state FROM tool_operations WHERE tool_name='remember_character_sticker'").all()
  assert.equal(tools.length, 1); assert.equal(tools[0]!.state, 'completed')
  assert.equal(f.database.connection.prepare("SELECT COUNT(*) AS n FROM tool_operations WHERE tool_name='exec_command'").get()!.n, 0)
  await assert.rejects(f.execute('remember_character_sticker', { ...metadata, source: 'last_image', blobId: f.attachment.id }), /exactly one/)
})

test('recent image references are limited to the active same-session, same-sender and same-character audience', async t => {
  const f = await stickerFixture('douyin-group'); t.after(f.close)
  const repository = new AttachmentRepository(f.database), original = f.input.metadata as Record<string, JsonValue>
  f.inputs.finish(f.input)
  const claim = (updates: Record<string, JsonValue> = {}) => {
    f.inputs.enqueue(f.session.id, '收藏上一张', randomUUID(), toJson({ ...original, attachments: [], ...updates }))
    return f.inputs.claim(f.session.id)!
  }
  let current = claim()
  assert.equal(repository.stickerImage(f.session.id, current.turnId).blobId, f.attachment.id)
  assert.equal(repository.stickerImage(f.session.id, current.turnId, f.attachment.id).blobId, f.attachment.id)
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId, randomUUID()), /不存在/)
  assert.throws(() => repository.stickerImage(randomUUID(), current.turnId, f.attachment.id), /active input/)
  f.inputs.finish(current)
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId), /active input/)
  current = claim({ channelContext: { channel: 'douyin', kind: 'group', senderId: 'other-member' } })
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId, f.attachment.id), /不存在/)
  f.inputs.finish(current)
  current = claim({ participants: [{ assistantId: 1, characterId: 99 }] })
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId), /角色范围/)
  f.inputs.finish(current)
  current = claim({ channelContext: { channel: 'douyin', kind: 'group' } })
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId), /无法确认.*发送者/)
  f.inputs.finish(current)
})

test('nearest gallery images require an explicit selection; stale and cancelled sources are never silently substituted', async t => {
  const f = await stickerFixture('douyin'); t.after(f.close)
  const original = f.input.metadata as Record<string, JsonValue>, repository = new AttachmentRepository(f.database)
  f.inputs.finish(f.input)
  const second = await f.blobs.put(Buffer.concat([gif, Buffer.from([0])]), 'image/gif')
  const snapshots = await f.attachments.snapshot([{ blobId: f.attachment.id, mime: 'image/gif' }, { blobId: second.id, mime: 'image/gif' }])
  f.inputs.enqueue(f.session.id, '两张图', randomUUID(), toJson({ ...original, attachments: snapshots }))
  const gallery = f.inputs.claim(f.session.id)!; f.inputs.finish(gallery)
  f.inputs.enqueue(f.session.id, '收藏', randomUUID(), toJson({ ...original, attachments: [] }))
  const current = f.inputs.claim(f.session.id)!
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId), /包含多张图片/)
  assert.equal(repository.stickerImage(f.session.id, current.turnId, second.id).blobId, second.id)
  f.database.connection.prepare("UPDATE inputs SET state='cancelled' WHERE id=?").run(gallery.id)
  assert.throws(() => repository.stickerImage(f.session.id, current.turnId, second.id), /不存在/)
  f.database.connection.prepare("UPDATE inputs SET state='completed',metadata_json=? WHERE id=?").run(JSON.stringify({ ...original, attachments: [snapshots[1]] }), gallery.id)
  assert.equal(repository.stickerImage(f.session.id, current.turnId, f.attachment.id).blobId, f.attachment.id)
  f.inputs.finish(current)
})
