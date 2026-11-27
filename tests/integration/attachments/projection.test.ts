import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'
import { ImageProjection } from '../../../src/modules/attachments/index.ts'
import { attachmentFixture } from './fixture.ts'

test('model projection is bounded and deterministic across restart while the original bytes remain unchanged', async t => {
  const f = await attachmentFixture(t)
  const original = await sharp({ create: { width: 3200, height: 1600, channels: 4, background: '#a35262a0' } }).png().toBuffer()
  const blob = await f.blobs.put(original, 'image/png')
  const refs = await f.attachments.snapshot([{ blobId: blob.id, mime: blob.mime, filename: 'C:\\fakepath\\large.png' }])
  assert.equal(refs[0]!.filename, 'large.png')
  assert.equal(refs[0]!.width, 3200); assert.equal(refs[0]!.height, 1600)
  const [image] = await f.attachments.images(refs), bytes = Buffer.from(image!.data, 'base64')
  const metadata = await sharp(bytes).metadata()
  assert.equal(image!.mimeType, 'image/webp'); assert.ok(metadata.width! * metadata.height! <= 1_048_576)
  assert.ok(metadata.width! <= 2048 && metadata.height! <= 2048)
  assert.equal(metadata.exif, undefined); assert.equal(metadata.icc, undefined)
  assert.deepEqual((await f.blobs.read(blob.id)).bytes, original)
  assert.deepEqual(await new ImageProjection(f.blobs, f.database).image(refs[0]!, original), image)
  const count = Number(f.database.connection.prepare('SELECT COUNT(*) AS n FROM blobs').get()!.n)
  await Promise.all(Array.from({ length: 8 }, () => f.attachments.images(refs)))
  assert.equal(f.database.connection.prepare('SELECT COUNT(*) AS n FROM blobs').get()!.n, count)
  const cached = f.database.connection.prepare("SELECT value_json FROM runtime_settings WHERE key LIKE 'attachment.projection:%'").get()!
  const ref = JSON.parse(String(cached.value_json))
  await writeFile(path.join(f.root, 'blobs', ref.sha256.slice(0, 2), ref.sha256), Buffer.alloc(ref.byteLength))
  await assert.rejects(new ImageProjection(f.blobs, f.database).image(refs[0]!, original), /integrity/)
})

test('full image decoding rejects damaged rasters and excessive dimensions before admission; GIF originals stay intact', async t => {
  const f = await attachmentFixture(t)
  const broken = await f.blobs.put(Buffer.from('89504e470d0a1a0a00000000', 'hex'), 'image/png')
  await assert.rejects(f.attachments.snapshot([{ blobId: broken.id, mime: broken.mime }]))
  const huge = await sharp({ create: { width: 8193, height: 1, channels: 3, background: 'red' } }).png().toBuffer()
  const over = await f.blobs.put(huge, 'image/png')
  await assert.rejects(f.attachments.snapshot([{ blobId: over.id, mime: over.mime }]), /尺寸|像素/)
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64')
  const blob = await f.blobs.put(gif, 'image/gif'), refs = await f.attachments.snapshot([{ blobId: blob.id, mime: blob.mime }])
  const images = await f.attachments.images(refs)
  assert.notEqual(images[0]!.mimeType, 'image/gif')
  assert.deepEqual(await readFile(path.join(f.root, 'blobs', blob.sha256.slice(0, 2), blob.sha256)), gif)
  assert.equal((await sharp(Buffer.from(images[0]!.data, 'base64')).metadata()).pages ?? 1, 1)
})
