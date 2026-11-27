import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import sharp from 'sharp'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import { BlobService, BlobRepository } from '../../../src/modules/blobs/index.ts'
import { AttachmentCheckpoint, AttachmentRepository, AttachmentService, ImageProjection, attachmentTool } from '../../../src/modules/attachments/index.ts'
import { attachmentFixture } from './fixture.ts'

test('after actual compaction and database reopen, a text follow-up discovers and views the earlier image through real model requests', { timeout: 60000 }, async t => {
  const f = await attachmentFixture(t), session = f.repository.create('Historical image')
  const read = { action: 'read', encoding: 'image', blobId: '' }
  const model = await recordedModel([{ text: '图片收到了。' }, { text: '用户提供了一张图片，附件仍保存在会话中。' },
    { tool: 'read_attachment', input: { action: 'list', scope: 'history' } }, { tool: 'read_attachment', input: read }, { text: '重新看过了，是蓝色图片。' }])
  let service = new SessionService(f.repository, model.config, undefined, undefined, undefined, undefined, f.attachments)
  let reopened: EdenDatabase | undefined
  f.beforeClose(async () => { await service.close(); reopened?.close(); await model.close() })
  const bytes = await sharp({ create: { width: 24, height: 16, channels: 3, background: 'blue' } }).png().toBuffer()
  const blob = await f.blobs.put(bytes, 'image/png'); read.blobId = blob.id
  await service.startWithAttachments(session.id, '看这张图片', [{ blobId: blob.id, mime: blob.mime, filename: 'blue.png' }])
  await service.waitForIdle(session.id); assert.equal(service.faultCount(), 0)
  service.start(session.id, '压缩', randomUUID(), undefined, 'compact')
  await service.waitForIdle(session.id); assert.equal(service.faultCount(), 0)
  const compacted = f.repository.checkpoint(session.id)!
  assert.ok(compacted.entries.some(value => value && typeof value === 'object' && !Array.isArray(value) && value.type === 'compaction'))
  await service.close()
  reopened = new EdenDatabase(f.filename, 'local')
  const blobs = new BlobService(path.join(f.root, 'blobs'), new BlobRepository(reopened))
  const repository = new SessionRepository(reopened, 'local'); repository.useAttachmentStorage(new AttachmentCheckpoint(blobs))
  const attachments = new AttachmentService(blobs, undefined, new ImageProjection(blobs, reopened)), catalog = new AttachmentRepository(reopened)
  service = new SessionService(repository, model.config, (id, turn) => [attachmentTool(catalog, attachments, id, turn)], undefined, undefined, undefined, attachments)
  service.start(session.id, '请重新看一下之前那张图片')
  await service.waitForIdle(session.id); assert.equal(service.faultCount(), 0)
  assert.equal(model.requests.length, 5, JSON.stringify(reopened.connection.prepare('SELECT state,error FROM turns').all()))
  assert.match(JSON.stringify(model.requests[2]), /attachmentHistory/)
  assert.ok(JSON.stringify(model.requests[2]).includes(blob.id))
  const request = JSON.stringify(model.requests[4])
  assert.match(request, /data:image\/jpeg;base64,/)
  const picture = /data:image\/jpeg;base64,([A-Za-z0-9+/=]+)/.exec(request)![1]!
  const pixel = await sharp(Buffer.from(picture, 'base64')).raw().toBuffer()
  assert.ok(pixel[2]! > 220 && pixel[0]! < 20)
  const stored = JSON.stringify(reopened.connection.prepare('SELECT entry_json FROM checkpoint_entries WHERE session_id=? AND actor_id=?').all(session.id, ''))
  assert.ok(!stored.includes(picture)); assert.match(stored, /eden.blob-image.v1/)
  assert.deepEqual((await blobs.read(blob.id)).bytes, bytes)
})

test('twenty ordered pictures reach the model and invalid later raster admits no partial user input', { timeout: 60000 }, async t => {
  const f = await attachmentFixture(t), session = f.repository.create('Twenty images')
  const model = await recordedModel([{ text: '看到了全部二十张。' }]); model.config.contextWindow = 1_000_000
  const service = new SessionService(f.repository, model.config, undefined, undefined, undefined, undefined, f.attachments)
  f.beforeClose(async () => { await service.close(); await model.close() })
  const refs = []
  for (let index = 0; index < 20; index++) {
    const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: { r: index * 10, g: 0, b: 0 } } }).png().toBuffer()
    const blob = await f.blobs.put(png, 'image/png'); refs.push({ blobId: blob.id, mime: blob.mime, filename: `${index}.png` })
  }
  const broken = await f.blobs.put(Buffer.from('89504e470d0a1a0a0000', 'hex'), 'image/png')
  await assert.rejects(service.startWithAttachments(session.id, 'bad batch', [refs[0]!, { blobId: broken.id, mime: broken.mime }]))
  assert.equal(f.database.connection.prepare('SELECT COUNT(*) AS n FROM inputs').get()!.n, 0)
  await service.startWithAttachments(session.id, '全部看看', refs); await service.waitForIdle(session.id)
  assert.equal(service.faultCount(), 0)
  const urls = [...JSON.stringify(model.requests[0]).matchAll(/data:image\/jpeg;base64,([A-Za-z0-9+/=]+)/g)]
  assert.equal(urls.length, 20)
  let previous = -1
  for (const image of urls) {
    const rgb = await sharp(Buffer.from(image[1]!, 'base64')).raw().toBuffer()
    assert.ok(rgb[0]! >= previous); previous = rgb[0]!
  }
})
