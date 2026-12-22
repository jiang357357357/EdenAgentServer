import { createHash } from 'node:crypto'
import { z } from 'zod'
import { toJson, QQ_FILE_TRANSFER_TIMEOUT_MS } from '@eden/api'
import { MonHttpError, type MonClient } from '@eden/integrations'
import type { EdenDatabase } from '@eden/store'
import { ContactNotDeliveredError } from './contact-error.ts'
import { ownerQqTarget, assertQqOnline } from './qq-contact.ts'
import { QqFileDeliveryRepository } from './qq-file-repository.ts'
import { QqFileDeliveryUnknown } from './qq-file-error.ts'
import { contactFailureReason } from './contact-failure-reason.ts'

export interface FriendSelection { bot: string; number: string }
const friendSchema = z.object({ success: z.literal(true), data: z.object({
  bot_id: z.string(), bot_qq: z.string().regex(/^\d{5,20}$/), target_qq_number: z.string(),
}) })

export async function fileTarget(client: MonClient, signal: AbortSignal, friend?: FriendSelection) {
  if (!friend) return { ...await ownerQqTarget(client, signal), botQq: undefined }
  const raw = await client.get(`/api/devices/qq_bot/${friend.bot}/file-friend/?recipient=${friend.number}`, signal)
  const data = friendSchema.parse(raw).data
  if (data.bot_id !== friend.bot || data.target_qq_number !== friend.number)
    throw new ContactNotDeliveredError('QQ 好友与请求不匹配，未发送')
  return { bot: friend.bot, number: friend.number, botQq: data.bot_qq, online: true }
}

export interface OwnerQqFile { target: FriendSelection & { botQq?: string | undefined }; filename: string; bytes: Buffer; requestId: string }
const receiptSchema = z.object({ success: z.literal(true), data: z.object({
  status: z.literal('sent'), confirmed: z.literal(true), request_id: z.string(),
  target_qq_number: z.string(), filename: z.string(), byte_length: z.number().int(), sha256: z.string(),
  file_id: z.string().optional(), bot_qq: z.string().optional(),
}) })

function confirmFileReceipt(parsed: z.infer<typeof receiptSchema>['data'], input: OwnerQqFile, number: string, sha256: string) {
  if (parsed.bot_qq !== input.target.botQq || parsed.request_id !== input.requestId || parsed.target_qq_number !== number || parsed.filename !== input.filename
    || parsed.byte_length !== input.bytes.length || parsed.sha256 !== sha256) throw new Error('QQ file receipt does not match the approved file')
}

function destination(target: OwnerQqFile['target']) {
  return target.botQq ? { target_type: 'friend', bot_qq: target.botQq } : { target_type: 'user' }
}

export async function deliverOwnerQqFile(database: EdenDatabase, client: MonClient, sessionId: string, input: OwnerQqFile, signal: AbortSignal) {
  signal.throwIfAborted()
  const current = await fileTarget(client, signal, input.target.botQq ? input.target : undefined)
  if (current.botQq !== input.target.botQq || current.bot !== input.target.bot || current.number !== input.target.number)
    throw new ContactNotDeliveredError('QQ recipient changed after approval; approve the new target before sending')
  const sha256 = createHash('sha256').update(input.bytes).digest('hex')
  const metadata = { kind: 'file', bot_qq: current.botQq, bot: current.bot, target_qq_number: current.number,
    filename: input.filename, byte_length: input.bytes.length, sha256, request_id: input.requestId }
  const repository = new QqFileDeliveryRepository(database)
  signal.throwIfAborted()
  const previous = repository.begin(sessionId, input.requestId, JSON.stringify(metadata))
  if (previous !== undefined) return toJson(previous)
  try {
    assertQqOnline(current)
    const raw = await client.post(`/api/devices/qq_bot/${current.bot}/send-file/`, toJson({
      ...destination(current), target_qq_number: current.number, filename: input.filename,
      byte_length: input.bytes.length, sha256, content_base64: input.bytes.toString('base64'), request_id: input.requestId,
    }), signal, QQ_FILE_TRANSFER_TIMEOUT_MS + 60_000)
    const parsed = receiptSchema.parse(raw).data
    confirmFileReceipt(parsed, input, current.number, sha256)
    const receipt = { channel: 'qq', status: 'sent', confirmed: true, requestId: input.requestId,
      ...(current.botQq ? { botQq: current.botQq, recipientQq: current.number } : {}),
      filename: input.filename, byteLength: input.bytes.length, ...(parsed.file_id ? { fileId: parsed.file_id } : {}) }
    repository.confirm(input.requestId, receipt)
    return toJson(receipt)
  } catch (error) {
    const rejected = error instanceof ContactNotDeliveredError || error instanceof MonHttpError && [400, 401, 403, 404, 413, 422].includes(error.status)
    const reason = contactFailureReason(error)
    repository.fail(input.requestId, rejected, reason)
    if (error instanceof ContactNotDeliveredError) throw error
    if (rejected) throw new ContactNotDeliveredError(`Core rejected the QQ file${reason ? `：${reason}` : '; check the bot, recipient permissions and Core version'}`)
    throw new QqFileDeliveryUnknown()
  }
}
