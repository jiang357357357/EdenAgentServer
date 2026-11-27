import type { JsonValue } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { RuntimeTool } from '@eden/runtime-pi'
import { assertImageSignature, imageMime } from '../attachments/index.ts'
import { DOUYIN_VIDEO_UNREAD, DOUYIN_VIDEO_PARTIAL, DOUYIN_VIDEO_NO_AUDIO } from '../../model-prompts/douyin-channel.ts'

const object = (value: unknown): Record<string, JsonValue> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : {}
function actualImage(value: JsonValue) {
  const part = object(value)
  if (part.type !== 'image' || typeof part.data !== 'string' || typeof part.mimeType !== 'string') return false
  const mime = imageMime(part.mimeType)
  if (!mime) return false
  try { assertImageSignature(Buffer.from(part.data, 'base64'), mime); return true } catch { return false }
}
function currentVideo(database: EdenDatabase, sessionId: string, turnId: string, blobId: unknown) {
  const row = database.connection.prepare('SELECT metadata_json FROM inputs WHERE session_id=? AND turn_id=?').get(sessionId, turnId)
  const metadata = object(row && JSON.parse(String(row.metadata_json)))
  return Array.isArray(metadata.attachments) && metadata.attachments.some(value => {
    const ref = object(value)
    return ref.blobId === blobId && typeof ref.mime === 'string' && ref.mime.startsWith('video/')
  })
}
function preparedRange(input: Record<string, unknown>, body: Record<string, JsonValue>) {
  if (body.resolved_range) return object(body.resolved_range)
  const range = object(input.range), duration = Number(object(body.source).duration_ms) || 0
  return { start_ms: Number(range.start_time_seconds ?? 0) * 1000, end_ms: Number(range.end_time_seconds ?? duration / 1000) * 1000 }
}
function prepared(database: EdenDatabase, sessionId: string, turnId: string, input: Record<string, unknown>, body: Record<string, JsonValue>) {
  if (typeof body.job_id !== 'string' || !currentVideo(database, sessionId, turnId, object(input.source).attachment)) return
  const metadata = { range: preparedRange(input, body), source: object(body.source), processing: object(body.processing) }
  database.connection.prepare(`INSERT INTO douyin_video_analysis(session_id,turn_id,job_id,metadata_json) VALUES(?,?,?,?)
    ON CONFLICT(session_id,turn_id,job_id) DO UPDATE SET metadata_json=excluded.metadata_json,timeline_read=0,frames_read=0`)
    .run(sessionId, turnId, body.job_id, JSON.stringify(metadata))
}
function record(database: EdenDatabase, sessionId: string, turnId: string, name: string, input: Record<string, unknown>, value: JsonValue) {
  const raw = object(value), body = object(raw.structuredContent ?? raw)
  if (raw.isError === true) return
  if (name === 'prepare_video') { prepared(database, sessionId, turnId, input, body); return }
  if (typeof input.job_id !== 'string') return
  if (name === 'read_video_timeline' && body.truncated === false && typeof body.content === 'string' && body.content.length) database.connection.prepare(`UPDATE douyin_video_analysis SET timeline_read=1
    WHERE session_id=? AND turn_id=? AND job_id=?`).run(sessionId, turnId, input.job_id)
  if (!['get_video_frames', 'get_video_frame_previews'].includes(name) || !Array.isArray(raw.content)) return
  const images = raw.content.filter(actualImage)
  if (images.length) database.connection.prepare(`UPDATE douyin_video_analysis SET frames_read=frames_read+?
    WHERE session_id=? AND turn_id=? AND job_id=?`).run(images.length, sessionId, turnId, input.job_id)
}
/** Record only real processing/reading receipts for the current video attachment. */
export function trackDouyinVideoTools(database: EdenDatabase, tools: RuntimeTool[], sessionId: string, turnId: string) {
  if (database.connection.prepare('SELECT source_channel FROM session_classification WHERE session_id=?').get(sessionId)?.source_channel !== 'douyin') return tools
  return tools.map(tool => ({ ...tool, async execute(input: Record<string, unknown>, context: Parameters<RuntimeTool['execute']>[1]) {
    const result = await tool.execute(input, context)
    record(database, sessionId, turnId, tool.name, input, result)
    return result
  } }))
}
function fullyCovered(metadata: Record<string, JsonValue>[]) {
  const duration = Math.max(0, ...metadata.map(value => Number(object(value.source).duration_ms) || 0))
  const ranges = metadata.map(value => object(value.range)).sort((a, b) => Number(a.start_ms) - Number(b.start_ms))
  let end = 0
  for (const range of ranges) {
    if (Number(range.start_ms) > end + 500) return false
    end = Math.max(end, Number(range.end_ms) || 0)
  }
  return duration > 0 && end >= duration - 500
}
export function douyinVideoReply(database: EdenDatabase, sessionId: string, turnId: string, text: string) {
  const rows = database.connection.prepare(`SELECT metadata_json FROM douyin_video_analysis
    WHERE session_id=? AND turn_id=? AND timeline_read=1 AND frames_read>0`).all(sessionId, turnId)
  if (!rows.length) return DOUYIN_VIDEO_UNREAD
  const metadata = rows.map(row => object(JSON.parse(String(row.metadata_json))))
  const notes = [fullyCovered(metadata) ? '' : DOUYIN_VIDEO_PARTIAL,
    metadata.some(value => object(value.processing).transcript_status === 'unavailable') ? DOUYIN_VIDEO_NO_AUDIO : ''].filter(Boolean)
  return [text, ...notes].join('\n\n')
}
