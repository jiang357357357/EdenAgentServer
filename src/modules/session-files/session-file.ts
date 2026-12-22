import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { toJson, type JsonValue } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { BlobService } from '../blobs/index.ts'
import type { SessionRepository } from '../sessions/index.ts'
import { withWorkspaceFile, resolveWorkspaceLink, type WorkspaceService } from '../workspace/index.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'
import { detectImageMime } from '../attachments/index.ts'

export const sessionAttachmentLimit = 100_000_000
const schema = z.object({ path: z.string().min(1).max(4096) }).strict()

function fileMime(filename: string, bytes: Buffer) {
  const image = detectImageMime(bytes)
  if (image) return image
  if (bytes.subarray(0, 5).toString() === '%PDF-') return 'application/pdf'
  if (/\.(txt|md|csv|log)$/i.test(filename)) return 'text/plain'
  return 'application/octet-stream'
}

export function sessionFileTool(repository: SessionRepository, blobs: BlobService, workspace: WorkspaceService,
  sessionId: string, turnId: string, actorId?: string | number): RuntimeTool {
  return { name: 'attach_session_file', revision: 'eden.session.file.v2', executionMode: 'sequential',
    description: toolDescription('attach_session_file'),
    parameters: toJson(z.toJSONSchema(schema)) as Record<string, JsonValue>,
    async execute(raw, context) {
      const requested = schema.parse(raw).path
      const session = repository.read(sessionId)
      if (session.sourceChannel !== 'app' || session.purpose !== 'user_chat' || session.archived || session.status !== 'active')
        throw new Error('只能在当前 App 用户会话发送附件')
      if (path.isAbsolute(requested)) throw new Error('请使用工作区相对路径')
      const scope = workspace.snapshot()
      const target = await resolveWorkspaceLink(workspace, requested)
      if (target.type !== 'file' || target.size === null || target.size > sessionAttachmentLimit)
        throw new Error('请选择不超过 100 MB 的工作区普通文件')
      const info = await withWorkspaceFile(scope.root, requested, sessionAttachmentLimit, async (file, size) => {
        const header = Buffer.alloc(12)
        const { bytesRead } = await file.read(header, 0, header.length, 0)
        return blobs.putFile(file, fileMime(target.name, header.subarray(0, bytesRead)), size, context.signal)
      })
      workspace.assertSnapshot(scope)
      context.signal.throwIfAborted()
      context.assertCurrent?.()
      const part = { type: 'attachment', filename: target.name, mime: info.mime,
        blobId: info.id, byteLength: info.byteLength, sha256: info.sha256 }
      repository.events.append(sessionId, turnId, 'agent.message_end', {
        messageId: randomUUID(), message: { role: 'assistant', content: [part] },
        ...(actorId === undefined ? {} : { actor: { actorId } }),
      })
      return { attached: true, filename: target.name, byteLength: info.byteLength }
    },
  }
}
