import { randomUUID } from 'node:crypto'
import { consumeSpeechStream, OperationFailure, speechStreamKey, type DurableEvent, type SpeechStreamCursor } from '@eden/api'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { BodyError } from './blob-body.ts'
import { mobileAudioMime, mobileMessage, record } from './mobile-messages.ts'

type Services = Awaited<ReturnType<AccountRuntimes['get']>>['services']
type Turn = ReturnType<Services['voiceCalls']['speechTurn']>
type StopState = 'completed' | 'failed' | 'cancelled'
type Group = { key: string; messageId: string; index: number; revision: number; cursor?: SpeechStreamCursor }
type Segment = { group: Group; sequence: number; text: string }
const eventKinds = ['agent.message_update', 'agent.message_end', 'agent.stream_reset', 'agent.retry_scheduled'] as const
export const mobileCallClipLimit = 512
const clipByteLimit = 12 * 1024 * 1024

export function mobileCallSpeechFailure(error: unknown): string {
  const details = error instanceof OperationFailure ? error.details : undefined
  switch (details?.kind) {
    case 'speech_timeout': return '服务器合成通话语音超时'
    case 'speech_queue_full': return '语音合成队列已满，请稍后重试'
    case 'speech_paused': return '语音合成多次失败，本条回复已暂停自动合成'
    case 'speech_synthesis':
      return details.outcome === 'unknown' ? '服务器未能确认语音合成结果' : '语音合成服务未能生成这段音频'
    default: return '服务器未能生成可播放的角色语音'
  }
}

/** Audio references live only as long as their originating call and accepted input. */
export class MobileCallStream {
  private readonly jobs = new Map<AbortSignal, ReplySpeech>()
  private readonly expired = new WeakSet<AbortSignal>()

  poll(services: Services, sessionId: string, inputId: string, turn: Turn, after: number) {
    if (this.expired.has(turn.signal)) throw new BodyError(409, '通话语音已过期')
    let job = this.jobs.get(turn.signal)
    if (!job) {
      if (after !== 0) throw new BodyError(409, '通话语音游标已失效')
      if (this.jobs.size >= 16) throw new BodyError(429, '通话语音服务忙碌')
      const release = () => {
        this.expired.add(turn.signal)
        this.jobs.delete(turn.signal)
      }
      job = new ReplySpeech(services, sessionId, inputId, turn, release)
      this.jobs.set(turn.signal, job)
    }
    return job.poll(after)
  }

  asset(turn: Turn, assetId: string) { return this.jobs.get(turn.signal)?.asset(assetId) ?? null }
}

class ReplySpeech {
  private readonly groups = new Map<string, Group>()
  private readonly closedMessages = new Set<string>()
  private readonly queue: Segment[] = []
  private readonly clips: { asset: string; text: string }[] = []
  private readonly expiry: ReturnType<typeof setTimeout>
  private readonly release: () => void
  private after: string
  private drained = false
  private released = false
  private active: { group: Group; requestId: string } | undefined
  private state: 'pending' | StopState = 'pending'
  private error: string | undefined

  constructor(private readonly services: Services, private readonly sessionId: string, private readonly inputId: string,
    private readonly turn: Turn, release: () => void) {
    this.after = services.repository.events.turnCursor(sessionId, turn.turnId)
    this.release = () => {
      this.released = true
      clearTimeout(this.expiry)
      turn.signal.removeEventListener('abort', this.release)
      this.stop('cancelled')
      release()
    }
    this.expiry = setTimeout(this.release, 90_000).unref()
    turn.signal.addEventListener('abort', this.release, { once: true })
  }

  poll(after: number) {
    this.expiry.refresh()
    if (after > this.clips.length) throw new BodyError(409, '通话语音游标无效')
    if (this.state === 'pending') this.advance()
    if (this.state === 'cancelled') return { state: this.state, clips: [], after }
    const clips = this.clips.slice(after, after + 12)
    const next = after + clips.length
    const state = next < this.clips.length ? 'pending' : this.state
    return { state, clips, after: next, ...(state === 'failed' && this.error ? { error: this.error } : {}) }
  }

  async asset(assetId: string) {
    if (this.released || this.state === 'cancelled' || !this.clips.some(clip => clip.asset === assetId)) return null
    const { blobs } = this.services
    const asset = blobs.info(assetId)
    if (!mobileAudioMime.test(asset.mime)) return null
    if (asset.byteLength > clipByteLimit) throw new BodyError(413, '通话音频片段过大')
    const { info, bytes } = await blobs.read(assetId)
    if (this.released) return null
    this.expiry.refresh()
    return { mime: info.mime, data: bytes.toString('base64') }
  }

  private advance() {
    const input = this.services.sessions.readInputState(this.sessionId, this.inputId)
    if (!input || !['queued', 'running', 'completed'].includes(input.state)) { this.stop('cancelled'); return }
    const events = this.services.repository.events
    const batch = events.projectionBatch(this.sessionId, this.after, eventKinds, 24)
    this.after = batch.throughSeq
    for (const event of batch.events) {
      if (this.state !== 'pending') return
      if (event.turnId === this.turn.turnId) this.collect(event)
    }
    this.drained = input.state === 'completed' && BigInt(this.after) >= events.latestSequence(this.sessionId)
    this.pump()
  }

  private collect(event: DurableEvent) {
    const payload = record(event.payload)
    if (event.kind === 'agent.stream_reset' || (event.kind === 'agent.retry_scheduled' && payload.operation === 'model')) {
      this.resetDrafts()
      return
    }
    if (event.kind === 'agent.retry_scheduled') return
    const messageId = payload.messageId ?? payload.messageID
    if (typeof messageId !== 'string' || this.closedMessages.has(messageId)) return
    const final = event.kind === 'agent.message_end'
    const message = mobileMessage(event)[0]
    const texts = !message || message.outgoing ? [] : message.parts.flatMap(part => part.type === 'text' ? [part.text] : [])
    for (const [index, text] of texts.entries()) this.collectGroup(messageId, index, text, final)
    if (!final) return
    this.closedMessages.add(messageId)
    for (const group of this.groups.values()) {
      if (group.messageId === messageId && group.index >= texts.length) {
        this.discard(group)
        this.groups.delete(group.key)
      }
    }
  }

  private resetDrafts() {
    for (const [key, group] of this.groups) {
      if (this.closedMessages.has(group.messageId)) continue
      this.discard(group)
      this.groups.set(key, { key, messageId: group.messageId, index: group.index, revision: group.revision + 1 })
    }
  }

  private collectGroup(messageId: string, index: number, text: string, final: boolean) {
    const key = speechStreamKey(messageId, index)
    const previous = this.groups.get(key)
    const update = consumeSpeechStream(text, 'text_only', previous?.cursor, final)
    let group = previous ?? { key, messageId, index, revision: 0 }
    if (update.resetRequired) {
      this.discard(group)
      group = { ...group, revision: group.revision + 1 }
    }
    group.cursor = update.cursor
    this.groups.set(key, group)
    if (this.clips.length + this.queue.length + Number(Boolean(this.active)) + update.chunks.length > mobileCallClipLimit) {
      this.stop('failed', '本轮回复的语音片段数量超过上限')
      return
    }
    const start = update.cursor.committedChunks - update.chunks.length
    this.queue.push(...update.chunks.map((value, offset) => ({ group, sequence: start + offset, text: value })))
  }

  private discard(group: Group) {
    for (let i = this.queue.length - 1; i >= 0; i--) if (this.queue[i]!.group === group) this.queue.splice(i, 1)
    if (this.active?.group === group) this.cancelActive()
  }

  private pump() {
    if (this.active || this.state !== 'pending') return
    const segment = this.queue.shift()
    if (segment) void this.synthesize(segment)
    else if (this.drained) this.state = 'completed'
  }

  private async synthesize({ group, sequence, text }: Segment) {
    const request = { group, requestId: randomUUID() }
    this.active = request
    try {
      const clip = await this.services.speech.synthesize({ sessionId: this.sessionId, messageId: group.messageId,
        segmentGroupId: speechStreamKey(group.messageId, group.index, group.revision), groupIndex: group.index,
        sequence, text, configId: this.turn.configId, mode: 'text_only', requestId: request.requestId, intent: 'auto' })
      if (this.active === request && this.state === 'pending') this.clips.push({ asset: clip.audio_blob_id, text: clip.text })
    } catch (error) {
      if (this.active === request) this.stop('failed', mobileCallSpeechFailure(error))
    } finally {
      if (this.active === request) this.active = undefined
      this.pump()
    }
  }

  private cancelActive() {
    const request = this.active
    this.active = undefined
    if (!request) return
    try { this.services.speech.cancel({ sessionId: this.sessionId, requestId: request.requestId }) }
    catch { /* The session or runtime may be closing. */ }
  }

  private stop(state: StopState, error?: string) {
    this.state = state
    this.error = error
    this.queue.length = 0
    this.cancelActive()
  }
}
