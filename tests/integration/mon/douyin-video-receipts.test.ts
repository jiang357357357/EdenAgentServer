import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { toJson } from '@eden/api'
import { videoFixture } from '../video/fixture.ts'
import { trackDouyinVideoTools } from '../../../src/modules/douyin-channel/index.ts'
import { douyinVideoReply } from '../../../src/modules/douyin-channel/video-analysis.ts'

test('video replies require real current-turn timeline and frame reads, mark partial coverage and audio failures, and reset repeated processing receipts', async t => {
  let audio = 'complete'
  let validImage = false
  const f = await videoFixture({ async call(_scope, name, raw) {
    const args = raw as Record<string, any>
    if (name === 'prepare_local_video') {
      const start = Number(args.range?.start_time_seconds ?? 0), end = Number(args.range?.end_time_seconds ?? 2)
      return toJson({ structuredContent: { job_id: (start ? '2' : '1').repeat(32), status: 'complete', source: { duration_ms: 8000 },
        resolved_range: { start_ms: start * 1000, end_ms: end * 1000, duration_ms: (end - start) * 1000 }, processing: { transcript_status: audio } } })
    }
    if (name === 'read_video_timeline') return { structuredContent: { truncated: false, content: 'F\t1000\tf_001000' } }
    return { content: [{ type: 'image', mimeType: 'image/png', data: validImage ? 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAAAAC0lEQVR42mP8/x8A' : 'not-an-image' }] }
  }, async close() {} }, 'douyin'); t.after(f.close)
  const blob = await f.accept(Buffer.from('synthetic source video'))
  const reply = () => douyinVideoReply(f.db, f.session.id, f.scope().turnId, '视频结论')
  const call = (name: string, input: Record<string, unknown>) => trackDouyinVideoTools(f.db, f.tools(), f.session.id, f.scope().turnId)
    .find(tool => tool.name === name)!.execute(input, { callId: randomUUID(), signal: new AbortController().signal })
  assert.match(reply(), /未完成视频时间线和画面/)
  await call('get_video_frames', { job_id: '9'.repeat(32), frame_ids: ['f_001000'] })
  assert.match(reply(), /未完成视频时间线和画面/)
  await call('prepare_video', { source: { attachment: blob.id }, range: { start_time_seconds: 0, end_time_seconds: 2 } })
  await call('read_video_timeline', { job_id: '1'.repeat(32) }); assert.match(reply(), /未完成视频时间线和画面/)
  await call('get_video_frames', { job_id: '1'.repeat(32), frame_ids: ['f_001000'] }); assert.match(reply(), /未完成视频时间线和画面/)
  validImage = true
  await call('get_video_frames', { job_id: '1'.repeat(32), frame_ids: ['f_001000'] }); assert.match(reply(), /部分片段/)
  await call('prepare_video', { source: { attachment: blob.id }, range: { start_time_seconds: 2, end_time_seconds: 8 } })
  await call('read_video_timeline', { job_id: '2'.repeat(32) })
  await call('get_video_frame_previews', { job_id: '2'.repeat(32), frame_ids: ['f_001000'] }); assert.equal(reply(), '视频结论')
  audio = 'unavailable'
  await call('prepare_video', { source: { attachment: blob.id }, range: { start_time_seconds: 0, end_time_seconds: 2 } })
  assert.match(reply(), /部分片段/)
  await call('read_video_timeline', { job_id: '1'.repeat(32) })
  await call('get_video_frames', { job_id: '1'.repeat(32), frame_ids: ['f_001000'] })
  assert.match(reply(), /声音未能完成转写/); assert.doesNotMatch(reply(), /部分片段/)
  f.next(); assert.match(reply(), /未完成视频时间线和画面/)
})
