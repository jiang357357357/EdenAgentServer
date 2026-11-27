import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { createServer } from 'node:http'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { douyinTurnSchema, DOUYIN_GALLERY_MAX_IMAGES } from '@eden/api'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { DouyinChannelBridge, DouyinToolClient } from '../../../src/modules/douyin-channel/index.ts'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import { BlobService, BlobRepository } from '../../../src/modules/blobs/index.ts'
import { AttachmentService } from '../../../src/modules/attachments/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import type { MonBindingService } from '../../../src/modules/mon/index.ts'
import { mockSharedCatalog } from './qq-shared-catalog.ts'

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-gallery-'))
  const db = new EdenDatabase(':memory:', 'mon'), repository = new SessionRepository(db, 'mon')
  const blobs = new BlobService(path.join(root, 'blobs'), new BlobRepository(db), 100 * 1024 * 1024)
  const attachments = new AttachmentService(blobs, 100 * 1024 * 1024)
  const model = await recordedModel([{ text: '按顺序看到了两张图。' }])
  const catalog = mockSharedCatalog(t, model.config); catalog.isMultimodal = true
  const sessions = new SessionService(repository, model.config, undefined, undefined, undefined, undefined, attachments)
  const identity = { coreBaseUrl: 'https://fixture.invalid', secret: 'synthetic-gallery-secret', userId: '7' }
  const binding = randomUUID(), photo = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC', 'base64')
  const pictures = [photo, Buffer.concat([photo, Buffer.from([0])])], ids: string[] = pictures.map(() => randomUUID())
  let revoked = false, released = false, corrupt = -1
  const reads: number[] = []
  const server = createServer((request, response) => {
    if (request.url === '/') { response.setHeader('Set-Cookie', 'eden_douyin=gallery_fixture; HttpOnly'); response.end(); return }
    assert.equal(request.headers.cookie, 'eden_douyin=gallery_fixture')
    assert.equal(request.headers['x-douyin-account'], '100'); assert.equal(request.headers['x-douyin-binding'], binding)
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/agent-context') { response.end(JSON.stringify({ userId: '7', accountId: '100', revision: revoked ? randomUUID() : binding })); return }
    const url = new URL(request.url!, 'http://fixture.invalid'), index = ids.indexOf(url.searchParams.get('assetId') ?? '')
    if (index < 0 || released) { response.writeHead(404).end('{}'); return }
    if (url.pathname === '/api/media/status') {
      response.end(JSON.stringify({ id: ids[index], kind: 'image', state: 'ready', mime: 'image/png', bytes: pictures[index]!.length })); return
    }
    if (url.pathname === '/api/media/bytes') {
      reads.push(index); response.setHeader('Content-Type', 'image/png')
      response.end(corrupt === index ? Buffer.alloc(pictures[index]!.length) : pictures[index]); return
    }
    response.writeHead(404).end('{}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const client = new DouyinToolClient(`http://127.0.0.1:${(server.address() as { port: number }).port}`)
  const bridge = new DouyinChannelBridge(identity, db, sessions, { catalog: async () => {} } as unknown as MonBindingService,
    blobs, new PermissionService(db, repository.events), undefined, client)
  const input = { schema_version: 'douyin-turn.v1', user_id: '7', account_id: '100', kind: 'private', target_id: '200', sender_id: '200',
    binding_id: binding, assistant_id: 1, character_id: 2, message_id: 'gallery-one', text: '请看看分享的图集',
    gallery: { total_count: 2, images: pictures.map((bytes, index) => ({ asset_id: ids[index], filename: `douyin-gallery-0${index + 1}.png`,
      mime: 'image/png', byte_length: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') })) } }
  t.after(async () => {
    await bridge.close(); await sessions.close(); await model.close()
    server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    db.close(); await rm(root, { recursive: true, force: true })
  })
  return { db, model, bridge, sessions, pictures, reads, input, catalog, release() { released = true }, revoke() { revoked = true }, corrupt(index: number) { corrupt = index } }
}

test('all ordered gallery images reach the actual model request and persistent attachment snapshots through account/binding checked HTTP', { timeout: 30000 }, async t => {
  const f = await fixture(t)
  const accepted = await f.bridge.submit(f.input) as { session_id: string; input_id: string }
  f.release() // Admission must have copied all bytes before the short-lived DLC handoff is released.
  await f.sessions.waitForIdle(accepted.session_id)
  assert.deepEqual(f.reads, [0, 1]); assert.equal(f.model.requests.length, 1)
  const encoded = JSON.stringify(f.model.requests[0]), pictures = f.pictures.map(v => v.toString('base64'))
  assert.ok(encoded.includes(pictures[0]!) && encoded.includes(pictures[1]!))
  assert.ok(encoded.indexOf(pictures[0]!) < encoded.indexOf(pictures[1]!))
  assert.match(encoded, /全部图片已按原顺序/); assert.doesNotMatch(encoded, /本条抖音视频已作为/)
  const metadata = JSON.parse(String(f.db.connection.prepare('SELECT metadata_json FROM inputs WHERE id=?').get(accepted.input_id)!.metadata_json))
  assert.equal(metadata.attachments.length, 2); assert.ok(metadata.attachments.every((a: { kind: string }) => a.kind === 'image'))
  assert.deepEqual(metadata.attachments.map((a: { filename: string }) => a.filename), ['douyin-gallery-01.png', 'douyin-gallery-02.png'])
  assert.equal(metadata.channelContext.gallery.total, 2); assert.equal(metadata.channelContext.video, undefined)
  assert.equal((await f.bridge.submit(f.input) as { input_id: string }).input_id, accepted.input_id)
  assert.equal(f.model.requests.length, 1)
})

test('a corrupt later image, revoked binding or non-multimodal model prevents gallery admission and partial model input', { timeout: 30000 }, async t => {
  const f = await fixture(t)
  f.corrupt(1); await assert.rejects(f.bridge.submit(f.input), /第 2 张.*完整性/)
  assert.equal(f.model.requests.length, 0)
  assert.equal(f.db.connection.prepare('SELECT COUNT(*) AS n FROM inputs').get()!.n, 0)
  f.corrupt(-1); f.catalog.isMultimodal = false
  await assert.rejects(f.bridge.submit(f.input), /未启用多模态/)
  f.catalog.isMultimodal = true; f.revoke()
  await assert.rejects(f.bridge.submit(f.input), /不再属于/)
  assert.equal(f.model.requests.length, 0)
})

test('gallery protocol rejects partial/repeated descriptors, excessive totals and mixed media before reading files', async t => {
  const f = await fixture(t), image = f.input.gallery.images[0]!
  for (const gallery of [
    { total_count: 2, images: [image] }, { total_count: 2, images: [image, image] },
    { total_count: DOUYIN_GALLERY_MAX_IMAGES + 1, images: Array(DOUYIN_GALLERY_MAX_IMAGES + 1).fill(image) },
    { total_count: 5, images: Array.from({ length: 5 }, () => ({ ...image, asset_id: randomUUID(), byte_length: 8 * 1024 * 1024 })) },
  ]) assert.equal(douyinTurnSchema.safeParse({ ...f.input, gallery }).success, false)
  assert.equal(douyinTurnSchema.safeParse({ ...f.input, image: { mime: 'image/png', data: f.pictures[0]!.toString('base64') } }).success, false)
  assert.equal(douyinTurnSchema.safeParse({ ...f.input, gallery: { total_count: 1, images: [image] } }).success, true)
  assert.equal(f.reads.length, 0)
})
