import { createHash } from 'node:crypto'
import { realpath } from 'node:fs/promises'
import path from 'node:path'
import type { z } from 'zod'
import type { douyinFileSchema } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { readWorkspaceBinaryFile } from '../workspace/index.ts'
import type { WorkspaceService } from '../workspace/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { DouyinToolClient, DouyinToolOrigin } from './tool-client.ts'

type Input = z.infer<typeof douyinFileSchema>
export async function sendDouyinFile(database: EdenDatabase, client: DouyinToolClient, origin: DouyinToolOrigin,
  workspace: WorkspaceService, permissions: PermissionService, sessionId: string, turnId: string,
  input: Input, context: Parameters<RuntimeTool['execute']>[1]) {
  const target = { kind: input.kind ?? (origin.kind === 'group' ? 'group' : 'private'), targetId: input.targetId ?? origin.targetId }
  const filename = input.filename ?? path.basename(input.path)
  if (!filename || /[\x00-\x1f\x7f/\\]/.test(filename)) throw new Error('发送文件名称无效')
  const location = workspace.snapshot(true), root = await realpath(location.root)
  await permissions.request({ ...context, sessionId, turnId }, 'douyin.send', `${origin.accountId}:${target.kind}:${target.targetId}`,
    { path: input.path, filename, format: input.format, workspaceRoot: root })
  context.signal.throwIfAborted(); context.assertCurrent?.(); workspace.assertSnapshot(location, true)
  const bytes = await readWorkspaceBinaryFile(root, input.path, 64 * 1024 * 1024)
  return sendDouyinBuffer(database, client, origin, bytes, filename, input.format, target, turnId, context, () => workspace.assertSnapshot(location, true))
}

export async function sendDouyinBuffer(database: EdenDatabase, client: DouyinToolClient, origin: DouyinToolOrigin, bytes: Buffer,
  filename: string, format: Input['format'], target: { kind: 'private' | 'group'; targetId: string }, turnId: string,
  context: Parameters<RuntimeTool['execute']>[1], assertCurrent: () => void = () => {}) {
  if (!filename || /[\x00-\x1f\x7f/\\]/.test(filename) || bytes.length > 64 * 1024 * 1024) throw new Error('文件名称无效或超过发送大小上限')
  const operationId = `douyin:${turnId}:${context.callId}`
  const fingerprint = createHash('sha256').update(bytes).update(JSON.stringify([origin.bindingId, filename, format, target])).digest('hex')
  const cached = database.connection.prepare('SELECT * FROM douyin_tool_uploads WHERE operation_key=?').get(operationId)
  let assetId: string
  if (cached) {
    if (cached.account_id !== origin.accountId || cached.fingerprint !== fingerprint) throw new Error('同一发送操作不能替换文件或目标')
    assetId = String(cached.asset_id)
  } else {
    const kind = format === 'audio-file' ? 'audio' : format
    const asset = await client.request(origin, `/api/media/upload?kind=${kind}&name=${encodeURIComponent(filename)}`, context.signal, undefined, bytes)
    if (!asset.id) throw new Error('抖音服务未确认文件上传')
    assetId = String(asset.id)
    database.connection.prepare('INSERT INTO douyin_tool_uploads VALUES(?,?,?,?,?)').run(operationId, origin.accountId, fingerprint, assetId, Date.now())
  }
  context.signal.throwIfAborted(); context.assertCurrent?.()
  assertCurrent()
  const operation = await client.request(origin, '/api/send', context.signal, { ...target, format, assetId, operationId })
  return client.settle(origin, operation, context.signal)
}
