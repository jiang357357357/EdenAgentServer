import { z } from 'zod'
import { douyinQuerySchema, douyinExecuteSchema, douyinFileSchema, douyinBlobSchema, toJson } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { SessionRepository } from '../sessions/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import type { WorkspaceService } from '../workspace/index.ts'
import { DOUYIN_TOOL_DESCRIPTIONS } from '../../model-prompts/douyin-tools.ts'
import { DouyinToolClient, douyinToolEndpoint, toolOrigin, type DouyinToolOrigin } from './tool-client.ts'
import { sendDouyinFile, sendDouyinBuffer } from './file-delivery.ts'
import type { BlobService } from '../blobs/index.ts'

const queryRoutes = { contacts: 'contacts', groups: 'groups', conversations: 'conversations', messages: 'messages', media: 'media',
  media_status: 'media/status', browser_status: 'web/status', video_feed: 'web/feed', operations: 'operations', operation_status: 'operations/status' } as const
type Execute = z.infer<typeof douyinExecuteSchema>
const sendKind = (kind: 'private' | 'group' | 'stranger') => kind === 'stranger' ? 'private' : kind
function execution(input: Execute, origin: DouyinToolOrigin, operationId: string): { route: string; body: object } {
  switch (input.action) {
    case 'open_browser': return { route: 'web/open', body: { operationId } }
    case 'close_browser': return { route: 'web/close', body: { operationId } }
    case 'browse_video': return { route: 'web/browse', body: { action: input.browseAction ?? 'feed', operationId, workId: input.workId } }
    case 'like_video': case 'favorite_video': return { route: 'web/reaction', body: { workId: input.workId, enabled: input.enabled ?? true,
      reaction: input.action === 'like_video' ? 'like' : 'favorite', operationId } }
    case 'comment_video': return { route: 'web/comment', body: { workId: input.workId, text: input.text, operationId } }
    case 'download_video': return { route: 'web/download', body: { workId: input.workId, operationId } }
    default: return conversationExecution(input.action, input, origin, operationId)
  }
}

function conversationExecution(action: 'send_message' | 'share_video' | 'sync_history' | 'download_media',
  input: Execute, origin: DouyinToolOrigin, operationId: string) {
  const target = { kind: input.kind ?? (origin.kind === 'group' ? 'group' : 'private'), targetId: input.targetId ?? origin.targetId }
  switch (action) {
    case 'send_message': return { route: 'send', body: { ...target, kind: sendKind(target.kind),
      format: input.format ?? 'text', text: input.text ?? '', operationId,
      assetId: input.assetId, coverAssetId: input.coverAssetId, workId: input.workId } }
    case 'share_video': return { route: 'send', body: { ...target, kind: sendKind(target.kind), format: 'share', workId: input.workId, operationId } }
    case 'sync_history': return { route: 'history/sync', body: { ...target, cursor: input.cursor, count: input.count } }
    case 'download_media': return { route: 'media/download', body: { assetId: input.assetId } }
  }
}
export function douyinTools(database: EdenDatabase, sessions: SessionRepository, permissions: PermissionService,
  workspace: WorkspaceService, sessionId: string, turnId: string, workspaceRoot?: string, blobs?: BlobService): RuntimeTool[] {
  if (database.connection.prepare('SELECT source_channel FROM session_classification WHERE session_id=?').get(sessionId)?.source_channel !== 'douyin') return []
  const client = new DouyinToolClient(douyinToolEndpoint(workspaceRoot))
  const contextOrigin = () => toolOrigin(database, sessions, sessionId)
  return [
    { name: 'douyin_query', schema: douyinQuerySchema, async execute(raw: unknown, context: Parameters<RuntimeTool['execute']>[1]) {
      const input = douyinQuerySchema.parse(raw), origin = contextOrigin()
      if (input.action === 'context') return toJson({ accountId: origin.accountId, kind: origin.kind, targetId: origin.targetId })
      await permissions.request({ ...context, sessionId, turnId }, 'douyin.read', input.action, toJson(input))
      if (input.action === 'comments') {
        context.signal.throwIfAborted(); context.assertCurrent?.()
        return toJson(await client.settle(origin, await client.request(origin, '/api/web/comments', context.signal,
          { workId: input.workId, count: input.count, operationId: `douyin:${turnId}:${context.callId}` }), context.signal))
      }
      const query = new URLSearchParams()
      if (input.action === 'messages') { query.set('kind', input.kind ?? origin.kind); query.set('targetId', input.targetId ?? origin.targetId) }
      if (input.before) query.set('before', String(input.before))
      if (input.id) query.set(input.action === 'media_status' ? 'assetId' : 'id', input.id)
      return toJson(await client.request(origin, '/api/' + queryRoutes[input.action] + (query.size ? '?' + query : ''), context.signal))
    } },
    { name: 'douyin_execute', schema: douyinExecuteSchema, async execute(raw: unknown, context: Parameters<RuntimeTool['execute']>[1]) {
      const input = douyinExecuteSchema.parse(raw), origin = contextOrigin()
      await permissions.request({ ...context, sessionId, turnId }, 'douyin.action', input.action, toJson(input))
      context.signal.throwIfAborted(); context.assertCurrent?.()
      const call = execution(input, origin, `douyin:${turnId}:${context.callId}`)
      return toJson(await client.settle(origin, await client.request(origin, '/api/' + call.route, context.signal, call.body), context.signal))
    } },
    { name: 'send_douyin_file', schema: douyinFileSchema, async execute(raw: unknown, context: Parameters<RuntimeTool['execute']>[1]) {
      return toJson(await sendDouyinFile(database, client, contextOrigin(), workspace, permissions, sessionId, turnId, douyinFileSchema.parse(raw), context))
    } },
    { name: 'send_douyin_blob', schema: douyinBlobSchema, async execute(raw: unknown, context: Parameters<RuntimeTool['execute']>[1]) {
      const input = douyinBlobSchema.parse(raw), origin = contextOrigin()
      if (!blobs) throw new Error('当前会话附件服务未就绪')
      await permissions.request({ ...context, sessionId, turnId }, 'douyin.send', input.targetId ?? origin.targetId, toJson(input))
      const { info, bytes } = await blobs.read(input.blobId)
      const format = input.format ?? blobFormat(info.mime)
      return toJson(await sendDouyinBuffer(database, client, origin, bytes, input.filename ?? blobFilename(info.mime), format,
        { kind: input.kind ?? (origin.kind === 'group' ? 'group' : 'private'), targetId: input.targetId ?? origin.targetId }, turnId, context))
    } },
  ].map(definition => ({ name: definition.name, revision: 'eden.douyin.native.v1', executionMode: 'sequential',
    description: DOUYIN_TOOL_DESCRIPTIONS[definition.name as keyof typeof DOUYIN_TOOL_DESCRIPTIONS],
    parameters: toJson(z.toJSONSchema(definition.schema, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>, execute: definition.execute }))
}
function blobFormat(mime: string) {
  if (mime.startsWith('image/')) return 'image' as const
  if (mime.startsWith('audio/')) return 'audio-file' as const
  return mime.startsWith('video/') ? 'video' as const : 'file' as const
}
function blobFilename(mime: string) {
  const extensions: Record<string, string> = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'audio/mpeg': '.mp3', 'audio/wav': '.wav' }
  return 'attachment' + (extensions[mime] ?? '.bin')
}
