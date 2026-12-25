import { channelDirectory } from '../mon/index.ts'
import type { MonServiceIdentity } from '@eden/integrations'
import type { EdenDatabase } from '@eden/store'
import { speechChunksForTTS } from '@eden/api'
import { accountKey, withAccount } from '../accounts/index.ts'
import { assistantParticipant, loadMonCatalog, parseCoreAssistant } from '../mon/index.ts'
import type { MonBindingService } from '../mon/index.ts'
import type { SessionService } from '../sessions/index.ts'

import { deviceTasks } from './device-tasks.ts'
import type { PermissionService } from '../permissions/index.ts'
import { z } from 'zod'
import type { VoiceCallService } from './call-service.ts'

const request = z.object({
  action: z.enum(['submit', 'status', 'cancel', 'close']),
  user_id: z.string().min(1), character_id: z.number().int().positive(),
  device_id: z.string().trim().min(1).max(128).optional(),
  process_id: z.number().int().positive(),
  call_id: z.string().uuid(), request_id: z.union([z.literal('opening'), z.string().uuid()]),
  text: z.string().trim().min(1).max(32000).optional(),
  suggested_opening: z.string().max(4096).optional(),
}).strict()
type Input = z.infer<typeof request>

export class VoiceChannelBridge {
  private readonly abort = new AbortController()
  private readonly pending = new Map<string, Promise<unknown>>()

  constructor(readonly identity: MonServiceIdentity, private readonly database: EdenDatabase,
    private readonly sessions: SessionService, private readonly mon: MonBindingService,
    private readonly calls: VoiceCallService, private readonly permissions?: PermissionService) {}

  async tasks(raw: unknown) {
    const userId = this.identity.userId
    if (!this.permissions || z.object({ user_id: z.string() }).parse(raw).user_id !== userId) throw new Error('设备账号不匹配')
    const account = { key: accountKey(this.identity.coreBaseUrl, userId), coreBaseUrl: this.identity.coreBaseUrl, userId }
    return withAccount(account, () => deviceTasks(raw, account.key, this.database, this.sessions, this.permissions!))
  }

  close() { this.abort.abort() }

  consumeNonce(nonce: string): void {
    this.database.transaction(() => {
      this.database.connection.prepare('DELETE FROM service_nonces WHERE expires_at<?').run(Date.now())
      if (Number(this.database.connection.prepare('SELECT COUNT(*) AS count FROM service_nonces').get()?.count) >= 10000)
        throw new Error('Service nonce capacity reached')
      this.database.connection.prepare('INSERT INTO service_nonces(nonce,expires_at) VALUES(?,?)').run(`voice:${nonce}`, Date.now() + 600000)
    })
  }


  async dispatch(raw: unknown) {
    const input = request.parse(raw)
    if (input.user_id !== this.identity.userId) throw new Error('通话账号不匹配')
    const account = { key: accountKey(this.identity.coreBaseUrl, input.user_id),
      coreBaseUrl: this.identity.coreBaseUrl, userId: input.user_id }
    const endpoint = input.device_id ? `esp32:${input.device_id}` as const : `core_call:${input.process_id}` as const
    const scope = [account.key, endpoint, String(input.character_id)]
    const key = JSON.stringify(scope)
    const previous = this.pending.get(key)
    const task = withAccount(account, async () => {
      await previous?.catch(() => {})
      this.abort.signal.throwIfAborted()
      const db = this.database.connection
      const row = db.prepare('SELECT session_id FROM voice_channel_sessions WHERE account_key=? AND endpoint=? AND character_id=?').get(...scope)
      let id = row && String(row.session_id)
      const call = `core-${input.call_id}`
      const opening = input.request_id === 'opening'
      if (input.action === 'submit') {
        if (opening === !!input.text) throw new Error('语音输入无效')
        if (id && !this.reusable(id, call, endpoint)) id = undefined
        if (!id) id = await this.create(input, scope)
        this.calls.open(id, call, endpoint, opening, input.suggested_opening)
        if (!opening) this.calls.submit(id, call, input.request_id, input.text!, undefined, endpoint)
      }
      if (!id) return { status: 'missing' }
      this.sessions.repository.ownership.assert(id)
      if (input.action === 'close' || input.action === 'cancel') {
        this.calls.end(id, call, endpoint)
        const active = db.prepare(`SELECT id FROM inputs WHERE session_id=? AND idempotency_key LIKE ?
          AND state IN ('queued','running','held')`).all(id, `voice:${call}:${input.action === 'close' ? '%' : input.request_id}`)
        for (const item of active) await this.sessions.cancelInput(id, String(item.id))
        return { status: 'closed' }
      }
      return this.replyState(id, call, endpoint, input)
    })
    this.pending.set(key, task)
    try { return await task } finally { if (this.pending.get(key) === task) this.pending.delete(key) }
  }

  private replyState(id: string, call: string, endpoint: Parameters<VoiceCallService['answer']>[2], input: Input) {
    const db = this.database.connection
    if (input.request_id === 'opening') {
      const answer = this.calls.answer(id, call, endpoint)
      return answer.state === 'answered' ? { status: 'completed', text: answer.text }
        : { status: answer.state === 'ringing' ? 'running' : 'failed' }
    }
    const turn = db.prepare('SELECT turn_id,state FROM inputs WHERE session_id=? AND idempotency_key=?')
      .get(id, `voice:${call}:${input.request_id}`)
    if (turn?.state !== 'completed') return { status: turn?.state ?? 'missing' }
    return this.finalReply(id, String(turn.turn_id))
  }

  private finalReply(id: string, turn: string) {
    const event = this.database.connection.prepare(`SELECT payload_json FROM events WHERE session_id=? AND turn_id=?
      AND kind='agent.message_end' AND json_extract(payload_json,'$.message.role')='assistant' ORDER BY seq DESC LIMIT 1`).get(id, turn)
    if (!event) return { status: 'failed' }
    const { content, stopReason } = JSON.parse(String(event.payload_json)).message
    if (stopReason && !['stop', 'length'].includes(stopReason)) return { status: 'failed' }
    const blocks: {type: string; text?: string}[] = Array.isArray(content) ? content : []
    if (blocks.some(block => block.type === 'toolCall')) return { status: 'failed' }
    const raw = typeof content === 'string' ? content : blocks.filter(block => block.type === 'text').map(block => block.text).join(' ')
    const text = speechChunksForTTS(raw, 'text_only').join(' ').trim()
    return text ? { status: 'completed', text } : { status: 'failed' }
  }

  private reusable(id: string, call: string, endpoint: Parameters<VoiceCallService['end']>[2]) {
    const db = this.database.connection
    const session = this.sessions.repository.read(id)
    if (!session.archived && session.status === 'active') return true
    if (this.sessions.isRunning(id) || db.prepare("SELECT 1 FROM inputs WHERE session_id=? AND state IN ('queued','running','held')").get(id))
      throw new Error('上轮通话尚未结束')
    this.calls.end(id, call, endpoint)
    return false
  }

  private async create(input: Input, scope: string[]) {
    const signal = this.abort.signal
    const {client,token} = await channelDirectory(this.mon,this.identity,signal)
    const detail = parseCoreAssistant(await client.get(`/api/agent/characters/${input.character_id}/`, signal), input.character_id)
    if (String(detail.character.id) !== String(input.character_id) || !(await loadMonCatalog(client, input.character_id, signal)).binding)
      throw new Error('通话角色或模型不可用')
    const sourceChannel = input.device_id ? 'esp32' : 'core_call'
    const participant = assistantParticipant(detail)
    const title = input.device_id ? `ESP32 · ${input.device_id}` : '语音通话'
    const session = this.sessions.repository.create(`${title} · ${detail.character.name}`, [participant],
      { sessionPurpose: 'user_chat', sourceChannel, locale: 'zh-CN', timezone: 'Asia/Shanghai' },
      { purpose: 'user_chat', sourceChannel })
    try {
      await this.mon.catalog({ sessionId: session.id, coreBaseUrl: this.identity.coreBaseUrl, coreToken: token, serviceCredential: true })
      signal.throwIfAborted()
      this.database.connection.prepare(`INSERT INTO voice_channel_sessions VALUES(?,?,?,?)
        ON CONFLICT(account_key,endpoint,character_id) DO UPDATE SET session_id=excluded.session_id`).run(...scope, session.id)
      return session.id
    } catch (error) {
      await this.sessions.endSession(session.id, 'closed')
      throw error
    }
  }
}
