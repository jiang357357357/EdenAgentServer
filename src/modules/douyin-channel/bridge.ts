import { createHash } from 'node:crypto'
import { MonClient, acquireMonServiceToken } from '@eden/integrations'
import type { MonServiceIdentity } from '@eden/integrations'
import type { EdenDatabase } from '@eden/store'
import { douyinChannelIdentitySchema, douyinTurnSchema, douyinStatusSchema } from '@eden/api'
import { withAccount } from '../accounts/index.ts'
import { loadMonCatalog } from '../mon/index.ts'
import type { MonBindingService } from '../mon/index.ts'
import type { SessionService } from '../sessions/index.ts'
import { channelAccount, DouyinSessions } from './sessions.ts'
import { rememberPeer } from '../sessions/channel-peer.ts'
import type { BlobService } from '../blobs/index.ts'
import { storeDouyinImage } from './images.ts'
import type { PermissionService } from '../permissions/index.ts'
import type { QuestionService } from '../questions/index.ts'
import { DouyinInteractions } from './interactions.ts'
import { storeDouyinVideo } from './videos.ts'
import type { DouyinToolClient } from './tool-client.ts'
import { douyinVideoReply } from './video-analysis.ts'
import { storeDouyinGallery } from './gallery.ts'
import type { DouyinStatus, DouyinTurn } from '@eden/api'

interface ReplyBlock { type?: string; text?: string }
interface ReplyMessage { role?: string; stopReason?: string; content?: string | ReplyBlock[] }
function replyText(content: ReplyMessage['content']) {
  return typeof content === 'string' ? content.trim() : Array.isArray(content)
    ? content.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').trim() : ''
}

/** The channel uses the existing assistant/model runtime, independently of connector subscriptions. */
export class DouyinChannelBridge {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly abort = new AbortController()
  private readonly conversations: DouyinSessions
  private readonly interactions: DouyinInteractions
  constructor(readonly identity: MonServiceIdentity, readonly database: EdenDatabase,
    private readonly sessions: SessionService, private readonly mon: MonBindingService, private readonly blobs?: BlobService,
    private readonly permissions?: PermissionService, questions?: QuestionService, private readonly videoClient?: DouyinToolClient) {
    this.conversations = new DouyinSessions(identity, database, sessions, mon, this.abort.signal)
    this.interactions = new DouyinInteractions(identity, database, sessions, permissions, questions)
  }

  consumeNonce(nonce: string) {
    this.database.transaction(() => {
      this.database.connection.prepare('DELETE FROM service_nonces WHERE expires_at<?').run(Date.now())
      if (Number(this.database.connection.prepare('SELECT COUNT(*) AS n FROM service_nonces').get()?.n) >= 10000)
        throw new Error('Service nonce capacity reached')
      this.database.connection.prepare('INSERT INTO service_nonces VALUES(?,?)').run(`douyin:${nonce}`, Date.now() + 600000)
    })
  }

  private owner(userId: string) {
    if (userId !== this.identity.userId) throw new Error('抖音助手不属于当前服务账号')
  }

  async availability(raw: unknown) {
    const input = douyinChannelIdentitySchema.parse(raw)
    this.owner(input.user_id)
    const token = await acquireMonServiceToken(this.identity, this.abort.signal)
    const result = await loadMonCatalog(new MonClient(this.identity.coreBaseUrl, token), input.character_id, this.abort.signal)
    if (String(result.catalog.character.id) !== String(input.character_id)) throw new Error('助手角色已变化，请重新保存')
    const row = this.database.connection.prepare('SELECT session_id FROM douyin_conversations WHERE user_id=? AND account_id=? AND binding_id=? LIMIT 1')
      .get(input.user_id, input.account_id, input.binding_id)
    const tools = withAccount(channelAccount(this.identity, input.user_id), () => this.sessions.toolCatalog(row ? String(row.session_id) : undefined))
    return { available: Boolean(result.binding), reason: result.binding ? null : 'NO_MODEL', protocol: 'douyin-turn.v2',
      images: result.catalog.current?.isMultimodal === true, galleries: true, tools: 'all', permission_mode: this.permissions?.mode() ?? 'restricted',
      tool_count: tools.length, tool_names: tools.map(tool => tool.name) }
  }

  submit(raw: unknown): Promise<unknown> {
    const input = douyinTurnSchema.parse(raw)
    this.owner(input.user_id)
    const key = `douyin:${input.user_id}:${input.account_id}:${input.kind}:${input.target_id}:${input.message_id}`
    const { peer, ...delivery } = input
    const hash = createHash('sha256').update(JSON.stringify(delivery)).digest('hex')
    const task = this.tail.then(async () => {
      this.abort.signal.throwIfAborted()
      const previous = this.database.connection.prepare(`SELECT d.request_hash,i.* FROM douyin_channel_inputs d
        JOIN inputs i ON i.id=d.input_id WHERE d.request_key=?`).get(key)
      if (previous) {
        if (previous.request_hash !== hash) throw new Error('同一抖音消息不能更换助手或内容后重复提交')
        return { accepted: true, input_id: String(previous.id), session_id: String(previous.session_id), status: String(previous.state) }
      }
      const sessionId = await this.conversations.resolve(input)
      rememberPeer(this.database, sessionId, { accountId: input.account_id, targetId: input.target_id, ...peer })
      if (input.image || input.video || input.gallery) {
        const token = await this.assertMultimodal(input)
        await this.mon.catalog({ sessionId, coreBaseUrl: this.identity.coreBaseUrl, coreToken: token, serviceCredential: true })
      }
      const context = { kind: 'douyin' as const, payload: { channel: 'douyin' as const, kind: input.kind,
        senderId: input.sender_id, reply_length: input.reply_length ?? 'medium',
        ...(input.video ? { video: true as const } : {}), ...(input.gallery ? { gallery: { total: input.gallery.total_count } } : {}) } }
      const commit = (result: { inputId: string }) => {
          this.database.connection.prepare('INSERT INTO douyin_channel_inputs VALUES(?,?,?)').run(key, hash, result.inputId)
      }
      const accepted = await withAccount(channelAccount(this.identity, input.user_id), async () => {
        if (!input.image && !input.video && !input.gallery) return this.sessions.start(sessionId, input.text, key, undefined, 'prompt', context, commit)
        const refs = await this.storeMedia(input)
        return this.sessions.startWithAttachments(sessionId, input.text, refs, key, undefined, commit, context)
      })
      return { accepted: true, input_id: accepted.inputId, session_id: sessionId, status: accepted.state }
    })
    this.tail = task.catch(() => {})
    return task
  }

  status(raw: unknown): DouyinStatus {
    const input = douyinStatusSchema.parse(raw)
    this.owner(input.user_id)
    const row = this.database.connection.prepare(`SELECT i.session_id,i.turn_id,i.state,i.metadata_json FROM inputs i
      JOIN douyin_channel_inputs d ON d.input_id=i.id WHERE i.id=? AND instr(d.request_key,?)=1`)
      .get(input.input_id, `douyin:${input.user_id}:${input.account_id}:${input.kind}:${input.target_id}:`)
    if (!row) throw new Error('抖音回复任务不存在或不属于当前会话')
    withAccount(channelAccount(this.identity, input.user_id), () => this.sessions.repository.ownership.assert(String(row.session_id)))
    const sessionId = String(row.session_id), turnId = String(row.turn_id)
    const progress = row.state === 'running' || row.state === 'completed' ? this.firstToolReply(sessionId, turnId) : undefined
    if (row.state !== 'completed') return { status: String(row.state), waiting: this.interactions.waiting(sessionId, turnId), ...(progress ? { progress } : {}) }
    const video = JSON.parse(String(row.metadata_json)).channelContext?.video === true
    const events = this.database.connection.prepare(`SELECT payload_json FROM events WHERE session_id=? AND turn_id=?
      AND kind='agent.message_end' ORDER BY seq DESC`).all(sessionId, turnId)
    for (const event of events) {
      const { message } = JSON.parse(String(event.payload_json)) as { message?: ReplyMessage }
      if (message?.role !== 'assistant' || message.stopReason && !['stop', 'length'].includes(message.stopReason)) continue
      if (Array.isArray(message.content) && message.content.some(block => block.type === 'toolCall')) continue
      const text = replyText(message.content)
      if (text) return { status: 'completed', text: video ? douyinVideoReply(this.database, sessionId, turnId, text) : text, ...(progress ? { progress } : {}) }
    }
    return { status: 'completed', text: '' }
  }

  private firstToolReply(sessionId: string, turnId: string) {
    const event = this.database.connection.prepare(`SELECT id, payload_json FROM events WHERE session_id=? AND turn_id=?
      AND kind='agent.message_end' AND json_extract(payload_json,'$.message.role')='assistant' ORDER BY seq LIMIT 1`).get(sessionId, turnId)
    if (!event) return undefined
    const { message } = JSON.parse(String(event.payload_json)) as { message: ReplyMessage }
    if (message.stopReason !== 'toolUse' || !Array.isArray(message.content)) return undefined
    const tool = message.content.findIndex(block => block.type === 'toolCall')
    const text = tool > 0 ? replyText(message.content.slice(0, tool)) : ''
    return text && text.length <= 4000 ? { id: String(event.id), text } : undefined
  }

  async close() { this.abort.abort(); await this.tail.catch(() => {}) }
  private async storeMedia(input: DouyinTurn) {
    if (!this.blobs) throw new Error('抖音图片存储尚未就绪')
    if ((input.video || input.gallery) && !this.videoClient) throw new Error('抖音媒体接收服务尚未就绪')
    if (input.gallery) return storeDouyinGallery(input, this.blobs, this.videoClient!, this.abort.signal)
    return input.video ? storeDouyinVideo(input, this.blobs, this.videoClient!, this.abort.signal) : storeDouyinImage(input, this.blobs)
  }
  pending(raw: unknown) { return this.interactions.pending(raw) }
  respond(raw: unknown) { return this.interactions.respond(raw) }
  cancel(raw: unknown) { return this.interactions.cancel(raw) }

  private async assertMultimodal(input: { user_id: string; character_id: number; video?: unknown }) {
    const token = await acquireMonServiceToken(this.identity, this.abort.signal)
    const result = await loadMonCatalog(new MonClient(this.identity.coreBaseUrl, token), input.character_id, this.abort.signal)
    if (String(result.catalog.character.id) !== String(input.character_id)) throw new Error('助手角色已变化，请重新保存')
    if (!result.catalog.current?.isMultimodal) {
      if (input.video) throw Object.assign(new Error('当前助手主模型未启用多模态，无法分析视频画面'), { code: 'video_model_unavailable' })
      throw new Error('当前助手主模型未启用多模态，请在模型设置中选择支持图片的模型')
    }
    return token
  }
}
