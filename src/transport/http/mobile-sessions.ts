import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { turnStartSchema } from '@eden/api'
import { serviceSignature } from '@eden/integrations'
import { z } from 'zod'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { accountKey, withAccount } from '../../modules/accounts/index.ts'
import { sessionAttachmentLimit } from '../../modules/session-files/index.ts'
import { detectImageMime } from '../../modules/attachments/index.ts'
import { BlobNotFoundError } from '../../modules/blobs/index.ts'
import { MessageDeletion } from '../../modules/sessions/index.ts'
import { BodyError, readBlobBody } from './blob-body.ts'
import { mobileHandlers } from './mobile-handlers.ts'
import { mobileVoiceSchema, mobileVoiceScope } from './mobile-call.ts'
import { mobileControlsSchema, mobileControlsScope, mobileSessionSummary } from './mobile-controls.ts'
import { mobileAssetId, mobileAudioMime, mobileCharacterId, mobileEventKinds, mobileMessage, mobileSticker, record } from './mobile-messages.ts'
import { withSavedSpeech } from './mobile-speech.ts'
import { mobileMessagesWithTools } from './mobile-tool-exchanges.ts'

export const mobileSessionsPath = '/internal/mobile/sessions'
const uploadLimit = 4 * 1024 * 1024
const attachmentLimit = 12 * 1024 * 1024 // legacy Base64 assets and inline media only
const writeScope = 'mobile:sessions:send'
const deleteScope = 'mobile:sessions:delete'
const readScope = 'mobile:sessions:read'
const scopes = new Set([readScope, writeScope, deleteScope, mobileVoiceScope, mobileControlsScope])
export const requestSchema = z.object({
  user_id: z.string().regex(/^[1-9][0-9]{0,18}$/),
  session_id: z.string().min(1).max(128).optional(),
  before: z.string().uuid().optional(),
  copy_reply: z.string().uuid().optional(),
  delete_reply: z.string().uuid().optional(),
  voice: mobileVoiceSchema.optional(),
  control: mobileControlsSchema.optional(),
  avatar: z.union([
    z.literal(true),
    z.object({ character_id: z.number().int().positive().safe(), event_id: z.string().uuid().optional() }).strict(),
  ]).optional(),
  send: z.object({
    request_id: z.string().uuid(),
    text: z.string().max(32_000),
    image: z.object({
      mime: z.enum(['image/jpeg', 'image/png', 'image/gif', 'image/webp']),
      data: z.string().min(4).max(Math.ceil(uploadLimit / 3) * 4).regex(/^[A-Za-z0-9+/]+={0,2}$/),
    }).strict().optional(),
  }).strict().optional(),
  stream: z.object({
    input_id: z.string().uuid(),
    after: z.string().regex(/^(0|[1-9][0-9]{0,18})$/).refine(value => value.length < 19 || value <= '9223372036854775807'),
  }).strict().optional(),
  asset: z.object({ id: mobileAssetId, event_id: z.string().uuid(), offset: z.number().int().min(0).max(sessionAttachmentLimit).optional() }).strict().optional(),
}).strict()
type MobileRequest = z.infer<typeof requestSchema>
export type MobileRuntime = Awaited<ReturnType<AccountRuntimes['get']>>

type MobileRepository = MobileRuntime['services']['sessions']['repository']

function requestScope(input: MobileRequest) {
  if (input.control) return mobileControlsScope
  if (input.voice) return mobileVoiceScope
  if (input.send) return writeScope
  return input.delete_reply ? deleteScope : readScope
}

function hasConversationOperation(input: MobileRequest) {
  return Boolean(input.send || input.delete_reply || input.copy_reply || input.before || input.avatar || input.stream || input.asset)
}

function send(response: ServerResponse, status: number, data: unknown) {
  if (Buffer.isBuffer(data)) {
    response.writeHead(status, { 'content-type': 'application/octet-stream', 'content-length': data.length, 'cache-control': 'no-store' })
      .end(data)
    return
  }
  if (!response.destroyed && !response.writableEnded)
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      .end(JSON.stringify(data))
}

function sendRequestError(response: ServerResponse, scope: unknown, error: unknown) {
  const status = error instanceof BodyError ? error.status
    : error instanceof z.ZodError || error instanceof SyntaxError ? 400 : 503
  const disclose = scope === mobileControlsScope || scope === mobileVoiceScope
  const message = disclose && error instanceof BodyError ? error.message : 'Mobile session request unavailable'
  send(response, status, { error: message })
}

export class MobileSessionsHttp {
  private readonly nonces = new Map<string, number>()
  private readonly handlers: ReturnType<typeof mobileHandlers>
  constructor(private readonly runtimes: AccountRuntimes) {
    this.handlers = mobileHandlers(runtimes)
  }

  async handle(request: IncomingMessage, response: ServerResponse) {
    const identity = this.runtimes.config.monIdentity
    if (this.runtimes.config.origin !== 'mon' || !identity) {
      send(response, 503, { error: 'Mobile session service unavailable' })
      return
    }
    if (request.method !== 'POST' || request.headers.origin) {
      send(response, 403, { error: 'Service requests only' })
      return
    }
    try {
      const scope = request.headers['x-mon-service-scope']
      if (typeof scope !== 'string' || !scopes.has(scope))
        throw new BodyError(401, 'Invalid service scope')
      const body = await readBlobBody(request, scope === writeScope ? Math.ceil(uploadLimit / 3) * 4 + 200_000 : 2048)
      if (!this.authorize(request, body, identity.secret, scope)) {
        send(response, 401, { error: 'Invalid service signature' })
        return
      }
      const input = requestSchema.parse(JSON.parse(body.toString('utf8')))
      if (scope !== requestScope(input)) throw new BodyError(403, 'Unexpected service operation')
      const account = {
        userId: input.user_id,
        coreBaseUrl: identity.coreBaseUrl,
        key: accountKey(identity.coreBaseUrl, input.user_id),
      }
      const runtime = await this.runtimes.get(account)
      const result = await withAccount(account, async () => {
        const repository = runtime.services.sessions.repository
        const conversationOperation = hasConversationOperation(input)
        if (input.control) {
          if (!this.handlers.controls) throw new BodyError(503, '桌面会话设置不可用')
          if (input.voice || conversationOperation)
            throw new BodyError(400, 'Invalid session control operation')
          return this.handlers.controls.handle(runtime, input.user_id, input.session_id, input.control)
        }
        if (input.voice) {
          if (!input.session_id) throw new BodyError(400, 'Session required')
          if (conversationOperation)
            throw new BodyError(400, 'Invalid voice operation')
          return this.handlers.voice.handle(runtime, input.user_id, input.session_id, input.voice)
        }
        if (input.session_id) return readConversation(runtime, input.session_id, input)
        if (conversationOperation)
          throw new BodyError(400, 'Session required')
        return { sessions: await mobileList(repository) }
      })
      send(response, result ? 200 : 404, result ?? { error: 'Desktop session or message cursor not found' })
    } catch (error) {
      sendRequestError(response, String(request.headers['x-mon-service-scope']), error)
    }
  }

  private authorize(request: IncomingMessage, body: Buffer, secret: string, scope: string) {
    const timestamp = String(request.headers['x-mon-service-timestamp'] ?? '')
    const nonce = String(request.headers['x-mon-service-nonce'] ?? '')
    const signature = String(request.headers['x-mon-service-signature'] ?? '')
    const now = Math.floor(Date.now() / 1000)
    if (request.headers['x-mon-service-id'] !== 'moncore'
      || !/^\d{1,12}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 60
      || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false
    const expected = serviceSignature(secret, 'moncore', scope, timestamp, nonce, mobileSessionsPath, body)
    if (!timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return false
    for (const [key, expires] of this.nonces) if (expires < now) this.nonces.delete(key)
    if (this.nonces.has(nonce)) return false
    this.nonces.set(nonce, Number(timestamp) + 60)
    return true
  }
}

export async function readConversation(runtime: MobileRuntime, id: string, input: MobileRequest) {
  const service = runtime.services.sessions
  const repository = service.repository
  try {
    const session = activeMobileSession(repository, id)
    if (!session) return null
    if (input.send) return submitConversation(runtime, id, input.send)
    if (input.delete_reply) return modifyReply(runtime, id, input.delete_reply, 'delete')
    if (input.copy_reply) return modifyReply(runtime, id, input.copy_reply, 'copy')
    if (input.stream) return streamConversation(runtime, id, input.stream)
    if (input.asset) return readAttachment(runtime, id, input.asset)
    if (input.avatar) return conversationAvatar(repository, session, input.avatar)
    return conversationPage(runtime, session, input.before)
  } catch (error) {
    if (error instanceof Error && [
      'Session not found', 'Message cursor not found in session', '会话不存在或不属于当前账号',
    ].includes(error.message))
      return null
    throw error
  }
}

export function activeMobileSession(repository: MobileRepository, id: string) {
  const session = repository.read(id)
  return session.status === 'active' && !session.archived && session.purpose === 'user_chat'
    && session.sourceChannel === 'app' ? session : null
}

export async function mobileList(repository: MobileRepository) {
  const sessions = await repository.listAsync(50, false, false, undefined, undefined, undefined, false)
  return sessions.map(mobileSessionSummary)
}

export function conversationPage(runtime: MobileRuntime, session: ReturnType<MobileRepository['read']>, before?: string) {
  const repository = runtime.services.sessions.repository
  const id = session.id
  const character_id = participantCharacter(session.participants[0])
  const page = repository.events.messages(id, before, 30)
  const messages = mobileMessagesWithTools(repository.events, id, page.items)
  return {
    title: session.title,
    character_id,
    messages: messages.some(message => !message.outgoing && message.sender_event_id)
      ? withSavedSpeech(messages, runtime.services.speech.list({ sessionId: id })) : messages,
    before: page.nextCursor,
  }
}

function conversationAvatar(repository: MobileRepository, session: ReturnType<MobileRepository['read']>,
  avatar: NonNullable<MobileRequest['avatar']>) {
  if (avatar === true) return { character_id: participantCharacter(session.participants[0]) }
  const { character_id: requested, event_id } = avatar
  if (session.participants.some(participant => participantCharacter(participant) === requested))
    return { character_id: requested }
  const event = event_id && repository.events.messageEvent(session.id, event_id, { stickers: true })
  return event && mobileMessage(event).some(message => message.sender_character_id === requested)
    ? { character_id: requested } : null
}

async function modifyReply(runtime: MobileRuntime, sessionId: string, eventId: string, action: 'copy' | 'delete') {
  const service = runtime.services.sessions
  const repository = service.repository
  const event = repository.events.messageEvent(sessionId, eventId, { stickers: true, deleted: action === 'delete' })
  const message = event && mobileMessage(event)[0]
  if (!message || message.outgoing) return null
  const deletion = new MessageDeletion(repository)
  if (action === 'copy') return { text: deletion.readReply(sessionId, message.id).text }
  try {
    const result = await service.configureWhileIdle(sessionId, async () => deletion.remove(sessionId, message.id, 'reply'))
    return { message_ids: result.messageIds ?? [message.id] }
  } catch (error) {
    if (error instanceof Error && /请等待|Wait for the session to become idle/.test(error.message))
      throw new BodyError(409, '请等待当前回答结束后再删除')
    throw error
  }
}

function participantCharacter(participant: unknown) {
  return mobileCharacterId(record(participant).characterId)
}

async function submitConversation(runtime: MobileRuntime, id: string, draft: NonNullable<MobileRequest['send']>) {
  if (!draft.text.trim() && !draft.image) throw new BodyError(400, '请输入消息')
  const service = runtime.services.sessions
  const attachments = []
  if (draft.image) {
    const bytes = Buffer.from(draft.image.data, 'base64')
    if (!bytes.length || bytes.length > uploadLimit || bytes.toString('base64') !== draft.image.data)
      throw new BodyError(400, '图片数据无效')
    const blob = await runtime.services.blobs.put(bytes, draft.image.mime)
    attachments.push({ blobId: blob.id, mime: blob.mime })
  }
  const params = turnStartSchema.parse({ sessionId: id, text: draft.text, attachments, idempotencyKey: `mobile:${draft.request_id}` })
  const accepted = params.attachments.length
    ? await service.startWithAttachments(id, params.text, params.attachments, params.idempotencyKey)
    : service.start(id, params.text, params.idempotencyKey)
  return { input_id: accepted.inputId, after: service.repository.events.turnCursor(id, accepted.turnId) }
}

export function streamConversation(runtime: MobileRuntime, id: string, stream: NonNullable<MobileRequest['stream']>) {
  const service = runtime.services.sessions
  const input = service.readInputState(id, stream.input_id)
  if (!input) return null
  const events = service.repository.events
  const batch = events.projectionBatch(id, stream.after, mobileEventKinds, 24)
  const running = input.state === 'running' || input.state === 'queued'
  return {
    after: batch.throughSeq,
    messages: mobileMessagesWithTools(events, id, batch.events.filter(event => event.turnId === input.turnId),
      { through: batch.throughSeq, running }),
    state: input.state,
    has_more: BigInt(batch.throughSeq) < events.latestSequence(id),
  }
}

async function readAttachment(runtime: MobileRuntime, id: string, attachment: NonNullable<MobileRequest['asset']>) {
  try { return await readSessionAsset(runtime, id, attachment) }
  catch (error) {
    if (error instanceof BlobNotFoundError || (error as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw error
  }
}

async function readSessionAsset(runtime: MobileRuntime, id: string, attachment: NonNullable<MobileRequest['asset']>) {
  const event = runtime.services.sessions.repository.events.messageEvent(id, attachment.event_id, { stickers: true })
  if (!event) return null
  const message = mobileMessage(event)[0]
  if (!message) return null
  const attached = message.parts.some(part => 'asset' in part && part.asset === attachment.id)
  if (attachment.offset !== undefined)
    return attached && event.kind === 'agent.message_end' ? downloadChunk(runtime, attachment.id, attachment.offset) : null
  if (event.kind === 'character.sticker.sent') return attached ? mobileSticker(event) : null
  if (attachment.id.startsWith('inline-')) return attached ? readInlineImage(event, attachment.id) : null
  const saved = !attached && !message.outgoing && runtime.services.speech.list({ sessionId: id, messageId: message.id })
    .some(segment => segment.audio_blob_id === attachment.id)
  if (!attached && !saved) return null
  return legacyBlob(runtime, attachment.id, saved)
}

async function legacyBlob(runtime: MobileRuntime, id: string, saved: boolean) {
  const blobs = runtime.services.blobs
  const asset = blobs.info(id)
  if (saved && !mobileAudioMime.test(asset.mime)) return null
  if (asset.byteLength > attachmentLimit) throw new BodyError(413, '附件太大')
  const { info, bytes } = await blobs.read(id)
  return { mime: info.mime, data: bytes.toString('base64') }
}

async function downloadChunk(runtime: MobileRuntime, id: string, offset: number) {
  if (id.startsWith('inline-')) return null
  const blobs = runtime.services.blobs
  const info = blobs.info(id)
  if (info.byteLength > sessionAttachmentLimit) throw new BodyError(413, '附件超过 100 MB')
  if (offset > info.byteLength) throw new BodyError(416, '附件偏移无效')
  return blobs.chunk(id, offset, Math.min(1024 * 1024, info.byteLength - offset))
}

function readInlineImage(event: Parameters<typeof mobileMessage>[0], id: string) {
  const content = record(record(event.payload).message).content
  const block = Array.isArray(content) ? record(content[Number(id.slice(7))]) : {}
  const data = block.data
  if (typeof data !== 'string') return null
  if (data.length > Math.ceil(attachmentLimit / 3) * 4) throw new BodyError(413, '附件太大')
  const bytes = Buffer.from(data, 'base64')
  if (bytes.length > attachmentLimit || bytes.toString('base64') !== data) return null
  const mime = detectImageMime(bytes)
  return mime ? { mime, data } : null
}
