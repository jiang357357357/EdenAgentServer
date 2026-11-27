import { z } from 'zod'
import { toJson, QQ_FILE_MAX_BYTES } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { AttachmentService } from './service.ts'
import type { AttachmentRepository } from './repository.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'

const parameters = z.object({
  action: z.enum(['list', 'read']), blobId: z.uuid().optional(),
  scope: z.enum(['current', 'history']).default('current'),
  encoding: z.enum(['text', 'base64', 'image']).default('text'),
  historyOffset: z.number().int().min(0).max(1000000).default(0),
  historyLimit: z.number().int().min(1).max(50).default(20),
  offset: z.number().int().min(0).max(QQ_FILE_MAX_BYTES).default(0),
  limit: z.number().int().min(1).max(16384).default(8192),
}).strict()

function textPage(bytes: Buffer, offset: number, limit: number) {
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch { throw new Error('附件不是有效的 UTF-8 文本；二进制内容请使用 base64 编码读取') }
  if (offset > text.length) throw new Error('offset 超出附件文本长度')
  if (offset && /[\uD800-\uDBFF]/.test(text[offset - 1]!) && /[\uDC00-\uDFFF]/.test(text[offset] ?? '')) throw new Error('offset 切分了一个 Unicode 字符')
  let end = Math.min(text.length, offset + limit)
  if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--
  if (end === offset && offset < text.length) end = Math.min(text.length, offset + 2)
  return { encoding: 'text', offsetUnit: 'utf16', content: text.slice(offset, end), nextOffset: end < text.length ? end : null }
}

export function attachmentTool(repository: AttachmentRepository, service: AttachmentService, sessionId: string, turnId: string, actorId?: string | number): RuntimeTool {
  return {
    name: 'read_attachment', revision: 'eden.attachments.v2',
    description: toolDescription('read_attachment'),
    parameters: toJson(z.toJSONSchema(parameters, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
    async execute(raw, context) {
      const input = parameters.parse(raw)
      context.signal.throwIfAborted()
      const snapshots = repository.current(sessionId, turnId)
      if (input.action === 'list') return input.scope === 'history'
        ? toJson(repository.history(sessionId, turnId, actorId, input.historyOffset, input.historyLimit)) : toJson({ attachments: snapshots })
      if (!input.blobId) throw new Error('读取附件需要附件列表中的 blobId')
      const snapshot = repository.resolve(sessionId, turnId, input.blobId, actorId)
      if (input.encoding === 'image') {
        if (snapshot.kind !== 'image') throw new Error('这个附件不是图片，请按文本或二进制读取')
        await service.images([snapshot])
        context.signal.throwIfAborted()
        repository.resolve(sessionId, turnId, input.blobId, actorId)
        return toJson({ blobId: snapshot.blobId, encoding: 'image', mime: snapshot.mime, width: snapshot.width ?? null,
          height: snapshot.height ?? null, preview: snapshot.mime === 'image/gif' ? 'first_frame' : 'still' })
      }
      const bytes = await service.read(snapshot)
      context.signal.throwIfAborted()
      repository.resolve(sessionId, turnId, input.blobId, actorId)
      if (input.encoding === 'text') return toJson({ blobId: snapshot.blobId, ...textPage(bytes, input.offset, input.limit) })
      if (input.offset > bytes.length) throw new Error('offset 超出附件字节长度')
      const end = Math.min(bytes.length, input.offset + input.limit)
      return { blobId: snapshot.blobId, encoding: 'base64', offsetUnit: 'bytes', content: bytes.subarray(input.offset, end).toString('base64'), nextOffset: end < bytes.length ? end : null }
    },
    async resultImages(result, signal) {
      if (!result || typeof result !== 'object' || Array.isArray(result) || result.encoding !== 'image' || typeof result.blobId !== 'string') return []
      signal.throwIfAborted()
      const snapshot = repository.resolve(sessionId, turnId, result.blobId, actorId)
      const images = await service.images([snapshot])
      signal.throwIfAborted()
      repository.resolve(sessionId, turnId, result.blobId, actorId)
      return images
    },
  }
}
