import type { CharacterSticker } from '@eden/api'
import { toJson } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { SessionRepository } from '../sessions/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import { assertImageSignature } from '../attachments/index.ts'
import { DouyinToolClient, douyinToolEndpoint, toolOrigin, sendDouyinBuffer } from '../douyin-channel/index.ts'
import { downloadStickerImage } from './image-source.ts'

type ToolContext = Parameters<RuntimeTool['execute']>[1]
type Receipt = Record<string, unknown>
function deliveryStatus(receipt: Receipt) {
  const result = receipt.result && typeof receipt.result === 'object' ? receipt.result as Receipt : {}
  if (receipt.businessStatus === 'succeeded' && receipt.confirmed === true && result.status === 'acknowledged') return 'success' as const
  if (['failed', 'cancelled', 'rejected'].includes(String(receipt.businessStatus))) return 'failed' as const
  if (receipt.businessStatus === 'pending' || ['queued', 'running'].includes(String(receipt.phase))) return 'pending' as const
  return 'unknown' as const
}

/** The selected sticker always goes to this session's durable Douyin conversation. */
export async function sendDouyinSticker(repository: SessionRepository, permissions: PermissionService,
  sessionId: string, turnId: string, sticker: CharacterSticker, context: ToolContext, assertCurrent: () => void, workspaceRoot?: string) {
  const origin = toolOrigin(repository.database, repository, sessionId)
  const target = { kind: origin.kind === 'group' ? 'group' as const : 'private' as const, targetId: origin.targetId }
  const client = new DouyinToolClient(douyinToolEndpoint(workspaceRoot))
  const check = () => {
    context.signal.throwIfAborted(); assertCurrent()
    if (repository.read(sessionId).sourceChannel !== 'douyin' || JSON.stringify(toolOrigin(repository.database, repository, sessionId)) !== JSON.stringify(origin))
      throw new Error('抖音会话绑定已变化，旧表情发送已停止')
  }
  check()
  await permissions.request({ ...context, sessionId, turnId, assertCurrent: check }, 'douyin.send', `${origin.accountId}:${target.kind}:${target.targetId}`,
    toJson({ action: 'send_character_sticker', stickerId: sticker.id, sticker: sticker.name, format: 'image', ...target }))
  check()
  await client.request(origin, '/api/agent-context', context.signal)
  const image = await downloadStickerImage(sticker.image_url, context.signal)
  assertImageSignature(image.bytes, image.mime); check()
  const extension = ({ 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' } as Record<string, string>)[image.mime]
  const receipt: Receipt = await sendDouyinBuffer(repository.database, client, origin, image.bytes, `sticker-${sticker.id}.${extension}`, 'image', target,
    turnId, { ...context, assertCurrent: check }, check).catch((error: unknown) => {
      // A lost or malformed mutation response cannot prove that nothing was sent.
      if (!(error instanceof TypeError || error instanceof SyntaxError)) throw error
      check()
      return { businessStatus: 'uncertain', confirmed: false, error: '发送回执未能读取，请核对抖音运行记录，不要自动重发' }
    })
  return { sticker, channel: 'douyin' as const, status: deliveryStatus(receipt),
    ...(typeof receipt.id === 'string' ? { operationId: receipt.id } : {}), receipt }
}
