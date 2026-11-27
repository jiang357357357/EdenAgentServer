import { qqSharedContextSchema } from '@eden/api'
import type { JsonValue } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { QqSharedRepository } from './shared-repository.ts'
import { sharedGroupInput } from '../../model-prompts/qq-shared-history.ts'
import { turnChannel } from '../../foundation/turn-input-context.ts'

export function sharedGroupRuntime(database: EdenDatabase,
  input: { id: string; sessionId: string; turnId: string; text: string; metadata?: JsonValue }, attachments: string) {
  const metadata = input.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return undefined
  const channel = turnChannel(metadata)
  if (channel.kind !== 'qq_group') return undefined
  const source = metadata.channelContext
  if (!channel.shared) {
    if (!metadata.job) throw new Error('QQ群任务缺少当前共享历史上下文')
    const origin = database.connection.prepare('SELECT origin_json FROM qq_group_inputs WHERE input_id=? AND session_id=? AND turn_id=?')
      .get(input.id, input.sessionId, input.turnId)
    if (!origin) throw new Error('QQ群后台任务缺少当前发言人绑定')
    const creator = qqSharedContextSchema.parse(JSON.parse(String(origin.origin_json)))
    return { text: sharedGroupInput({ ...creator, quote: undefined }, input.text, attachments), history: [] }
  }
  const context = qqSharedContextSchema.parse(source)
  const binding = database.connection.prepare('SELECT operator_qq,source_key FROM qq_group_inputs WHERE input_id=? AND session_id=? AND turn_id=?')
    .get(input.id, input.sessionId, input.turnId)
  if (!binding || binding.operator_qq !== context.operator_qq || binding.source_key !== context.source_key)
    throw new Error('Shared group runtime identity does not match the admitted input')
  const notices = database.connection.prepare("SELECT CAST(seq AS TEXT) AS seq,created_at,payload_json FROM events WHERE session_id=? AND kind='qq.role.changed' ORDER BY seq")
    .all(input.sessionId).map(row => ({ key: `role:${String(row.seq)}`, timestamp: new Date(Number(row.created_at)).toISOString(),
      text: String((JSON.parse(String(row.payload_json)) as { text: string }).text) }))
  return { text: sharedGroupInput(context, input.text, attachments), history: [...new QqSharedRepository(database).history(input.sessionId, context.sequence), ...notices] }
}
