import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { nativeVideoFixture } from './douyin-video-fixture.ts'
import { runtimeRoot } from '../video/fixture.ts'

test('native shared video reaches real FFmpeg/Whisper tools, timeline, model image input and confirmed analysis receipts', {
  skip: !existsSync(path.join(runtimeRoot, 'runtime.json')), timeout: 240000,
}, async t => {
  const f = await nativeVideoFixture(t); t.after(f.close)
  f.catalog.isMultimodal = false
  await assert.rejects(f.bridge.submit(f.input), /无法分析视频画面/)
  assert.equal(f.model.requests.length, 0); assert.equal(f.reads(), 0)
  f.catalog.isMultimodal = true
  assert.throws(() => f.bridge.submit({ ...f.input, video: { ...f.input.video, byte_length: 64 * 1024 * 1024 + 1 } }))
  await assert.rejects(f.bridge.submit({ ...f.input, video: { ...f.input.video, sha256: '0'.repeat(64) } }), /完整性校验/)
  f.corrupt(true); await assert.rejects(f.bridge.submit(f.input), /完整性校验/); f.corrupt(false)
  f.revoke(); await assert.rejects(f.bridge.submit(f.input), /不再属于/); f.restore()
  const accepted = await f.bridge.submit(f.input) as { session_id: string; input_id: string }
  await f.sessions.waitForIdle(accepted.session_id)
  assert.equal(f.sessions.faultCount(), 0)
  assert.deepEqual(f.calls, ['read_attachment', 'inspect_video', 'prepare_video', 'read_video_timeline', 'get_video_frames'])
  assert.equal(f.prepared[0]!.processing.final_frames, 4)
  assert.notEqual(f.prepared[0]!.processing.transcript_status, 'unavailable', JSON.stringify(f.prepared[0]))
  const result = f.status(accepted.input_id)
  assert.match(String(result.text), /合成视频摘要/); assert.doesNotMatch(String(result.text), /部分片段|未完成|未能完成转写/)
  const images = f.model.requests.flatMap(request => (request.messages as any[]).flatMap(message => Array.isArray(message.content) ? message.content : []))
    .filter(part => part.type === 'image_url')
  assert.equal(images.length, 4)
  assert.ok(images.every(part => part.image_url.url.startsWith('data:image/jpeg;base64,')))
  assert.deepEqual([...Buffer.from(images[0].image_url.url.split(',')[1], 'base64').subarray(0, 3)], [255, 216, 255])
  assert.match(JSON.stringify(f.model.requests[0]), /不能仅凭分享标题/)
  assert.doesNotMatch(JSON.stringify(f.model.requests), /isolated_cookie|synthetic-douyin-secret|media\/bytes/)
  const receipts = f.db.connection.prepare('SELECT timeline_read,frames_read FROM douyin_video_analysis').all()
  assert.deepEqual(receipts.map(row => ({ ...row })), [{ timeline_read: 1, frames_read: 4 }])
  const previousReads = f.reads()
  assert.equal((await f.bridge.submit(f.input) as { input_id: string }).input_id, accepted.input_id)
  assert.equal(f.reads(), previousReads, 'idempotent native retries must not download and analyze the same input twice')
  const metadata = JSON.parse(String(f.db.connection.prepare('SELECT metadata_json FROM inputs WHERE id=?').get(accepted.input_id)?.metadata_json))
  assert.equal(metadata.channelContext.video, true); assert.equal(metadata.attachments[0].kind, 'file')
  assert.equal(metadata.attachments[0].byteLength, f.bytes.length)
  f.replies.push({ text: '我已经看完视频，标题说明了一切。' })
  const skipped = await f.bridge.submit({ ...f.input, message_id: 'native-video-unread' }) as typeof accepted
  await f.sessions.waitForIdle(skipped.session_id)
  assert.match(String(f.status(skipped.input_id).text), /本轮未完成视频时间线和画面的读取/)
  assert.doesNotMatch(String(f.status(skipped.input_id).text), /标题说明了一切/)
})
