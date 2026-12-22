import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { toJson } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { BlobService } from '../blobs/index.ts'
import type { SessionRepository } from '../sessions/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import type { WorkspaceService } from '../workspace/index.ts'
import type { MonBindingService } from '../mon/index.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'
import { readQqWorkspaceFile } from './workspace-file.ts'
import { qqModelResult } from '../tool-results/index.ts'

const inputSchema = z.object({ path: z.string().min(1).max(4096),
  botId: z.string().regex(/^[1-9]\d{0,17}$/).optional(), recipientQq: z.string().regex(/^[1-9]\d{4,19}$/).optional(),
  filename: z.string().min(1).max(255).optional() }).strict()

function friendSelection(input: z.infer<typeof inputSchema>, session: ReturnType<SessionRepository['read']>) {
  if (!input.botId && !input.recipientQq) return
  if (session.sourceChannel !== 'app' || session.purpose !== 'user_chat') throw new Error('仅 App 用户会话可指定 QQ 好友')
  if (!input.botId || !input.recipientQq) throw new Error('指定好友时必须同时提供 botId 和 recipientQq')
  return { bot: input.botId, number: input.recipientQq }
}

function fingerprint(bytes: Buffer) {
  return { byteLength: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

function approvalResource(inQq: boolean, friend: boolean) {
  if (inQq) return 'current-qq-conversation'
  return friend ? 'qq-friend-file' : 'owner-default-qq-file'
}

function approvalDetails(input: z.infer<typeof inputSchema>, filename: string, workspaceRoot: string,
  recipient?: { bot: string; number: string; botQq?: string | undefined }, approved?: ReturnType<typeof fingerprint>) {
  return toJson({ path: input.path, filename, workspaceRoot,
    ...(approved ? { ...approved, botQq: recipient?.botQq } : {}),
    ...(recipient ? { botId: recipient.bot, recipientQq: recipient.number } : {}) })
}

function qqFilename(target: string, requested?: string) {
  const filename = requested ?? path.basename(target)
  if (!filename || filename === '.' || filename === '..' || /[\x00-\x1f\x7f/\\]/.test(filename))
    throw new Error('Invalid QQ filename')
  return filename
}

export function qqFileTool(repository: SessionRepository, blobs: BlobService,
  workspace: WorkspaceService, permissions: PermissionService,
  sessionId: string, turnId: string, mon?: Pick<MonBindingService, 'ownerQqFileTarget' | 'sendOwnerQqFile'>): RuntimeTool {
  return { name: 'send_qq_file', revision: 'eden.qq.file.v2', executionMode: 'sequential',
    description: toolDescription('send_qq_file'), modelResult: qqModelResult,
    parameters: toJson(z.toJSONSchema(inputSchema, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
    async execute(raw, context) {
      const input = inputSchema.parse(raw)
      const session = repository.read(sessionId)
      const friend = friendSelection(input, session)
      const inQq = session.sourceChannel === 'qq'
      if (!inQq && !mon) throw new Error('Mon Core must be connected before sending QQ files from this session')
      if (path.isAbsolute(input.path)) throw new Error('QQ file path must be relative to the workspace')
      const location = workspace.snapshot(true)
      const root = await realpath(location.root)
      const target = path.resolve(root, input.path)
      if (target === root || !target.startsWith(root + path.sep)) throw new Error('QQ file is outside the workspace')
      const filename = qqFilename(target, input.filename)
      const recipient = inQq ? undefined : await mon!.ownerQqFileTarget(sessionId, context.signal, friend)
      if (friend && !recipient?.botQq) throw new Error('未确认机器人 QQ，无法发送好友文件')
      const approved = friend ? fingerprint(await readQqWorkspaceFile(root, target)) : undefined
      await permissions.request({ ...context, sessionId, turnId }, 'contact.qq', approvalResource(inQq, Boolean(friend)),
        approvalDetails(input, filename, root, recipient, approved))
      context.signal.throwIfAborted()
      if (await realpath(workspace.commandRoot()) !== root) throw new Error('Workspace changed after QQ file permission request')
      workspace.assertSnapshot(location, true)
      const bytes = await readQqWorkspaceFile(root, target)
      context.signal.throwIfAborted()
      if (approved && fingerprint(bytes).sha256 !== approved.sha256) throw new Error('审批期间文件内容已变更，请重新确认')
      if (recipient) return mon!.sendOwnerQqFile(sessionId, { target: recipient, filename, bytes,
        requestId: `${turnId}:${context.callId}` }, context.signal)
      const info = await blobs.put(bytes, 'application/octet-stream')
      repository.events.append(sessionId, turnId, 'qq.file_requested',
        { blobId: info.id, filename, byteLength: info.byteLength, sha256: info.sha256 })
      return { queued: true, filename, byteLength: info.byteLength }
    },
  }
}
