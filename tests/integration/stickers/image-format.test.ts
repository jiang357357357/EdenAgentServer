import assert from 'node:assert/strict'
import test from 'node:test'
import { stickerFixture, metadata, gif } from './fixture.ts'
import { downloadStickerImage } from '../../../src/modules/stickers/image-source.ts'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a9sAAAAASUVORK5CYII=', 'base64')
test('actual PNG content under a webp URL and octet-stream headers is collected and sent with the correct MIME/filename', async t => {
  const f = await stickerFixture('douyin'); t.after(f.close)
  f.image(png, 'application/octet-stream'); f.stickerPath('/sticker.webp')
  const read = await downloadStickerImage(f.base + '/sticker.webp', new AbortController().signal)
  assert.equal(read.mime, 'image/png'); assert.deepEqual(read.bytes, png)
  const result = await f.execute('send_character_sticker', { sticker: '1' }) as any
  assert.equal(result.status, 'success'); assert.deepEqual(f.mediaUploads[0], png)
  assert.ok(f.requests.some(r => r.path.includes('name=sticker-1.png')))
  await f.execute('remember_character_sticker', { ...metadata, imageUrl: f.base + '/sticker.webp' })
  const image = f.uploaded[0]!.get('image') as File
  assert.equal(image.type, 'image/png'); assert.equal(image.name, 'sticker.png')
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png)
})

test('incorrect image headers cannot change valid bytes or disguise HTML, empty or oversized content', async t => {
  const f = await stickerFixture(); t.after(f.close)
  for (const mime of ['image/webp', 'application/octet-stream', 'text/plain']) {
    f.image(gif, mime)
    const image = await downloadStickerImage(f.base + '/image.gif', new AbortController().signal)
    assert.equal(image.mime, 'image/gif'); assert.deepEqual(image.bytes, gif)
  }
  for (const data of [Buffer.from('<html>login required</html>'), Buffer.alloc(0)]) {
    f.image(data, 'image/png')
    await assert.rejects(downloadStickerImage(f.base + '/image.gif', new AbortController().signal), /signature/)
  }
  f.image(Buffer.alloc(10 * 1024 * 1024 + 1), 'application/octet-stream')
  await assert.rejects(downloadStickerImage(f.base + '/image.gif', new AbortController().signal), /10 MiB/)
})
