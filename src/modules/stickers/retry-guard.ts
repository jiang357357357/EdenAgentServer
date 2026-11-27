import type { CharacterSticker } from '@eden/api'
import type { SessionRepository } from '../sessions/index.ts'

/** Stop repeated attempts for the same selected sticker inside one Douyin turn. A new user turn may retry. */
export function assertStickerSendAttempt(repository: SessionRepository, sessionId: string, turnId: string, sticker: CharacterSticker) {
  if (repository.read(sessionId).sourceChannel !== 'douyin') return
  const choices = new Set([String(sticker.id), sticker.name, ...sticker.aliases].map(value => value.trim().toLowerCase()))
  const operations = repository.database.connection.prepare(`SELECT state,request_json,result_json FROM tool_operations
    WHERE session_id=? AND turn_id=? AND tool_name='send_character_sticker' ORDER BY created_at DESC LIMIT 32`).all(sessionId, turnId)
  for (const operation of operations) {
    const request = JSON.parse(String(operation.request_json ?? '{}')) as { sticker?: unknown } | null
    if (typeof request?.sticker !== 'string' || !choices.has(request.sticker.trim().toLowerCase())) continue
    const result = JSON.parse(String(operation.result_json ?? '{}')) as { status?: unknown } | null
    if (result?.status === 'unknown' || result?.status === 'pending')
      throw new Error('本轮该表情已有结果不明或仍在处理的发送，请核对原操作，不要再次发送')
    if (operation.state === 'failed' || operation.state === 'unknown' || result?.status === 'failed')
      throw new Error('本轮该表情已发送失败，停止重复尝试。简短说明失败；不要自行执行排障命令或启动 HTTP 服务绕过，请等待用户下一步要求')
  }
}
