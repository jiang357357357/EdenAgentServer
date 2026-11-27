import { randomUUID } from 'node:crypto'
import { speechChunksForTTS, speechStreamKey } from '@eden/api'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { z } from 'zod'
import { BodyError } from './blob-body.ts'
import { mobileMessage } from './mobile-messages.ts'
import { VoiceCallRejected } from '../../modules/voice/index.ts'
import { MobileCallStream, mobileCallClipLimit, mobileCallSpeechFailure } from './mobile-call-stream.ts'

export const mobileVoiceScope = 'mobile:sessions:voice'
const pairingId = z.string().uuid()
const mobileCallKey = { pairing_id: pairingId, call_id: z.string().uuid() }
export const mobileVoiceSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('config'), pairing_id: pairingId, call_id: mobileCallKey.call_id.optional() }).strict(),
  z.object({ action: z.literal('open'), ...mobileCallKey, await_answer: z.literal(true).optional() }).strict(),
  z.object({ action: z.literal('answer'), ...mobileCallKey }).strict(),
  z.object({ action: z.literal('submit'), ...mobileCallKey, request_id: z.string().uuid(), text: z.string().trim().min(1).max(32_000) }).strict(),
  z.object({ action: z.literal('close'), ...mobileCallKey }).strict(),
  z.object({ action: z.literal('speech'), pairing_id: pairingId, event_id: z.string().uuid(), job_id: z.string().uuid() }).strict(),
  z.object({ action: z.literal('cancel'), pairing_id: pairingId, job_id: z.string().uuid() }).strict(),
  z.object({ action: z.literal('stream'), ...mobileCallKey, input_id: z.string().uuid(), after: z.number().int().min(0).max(mobileCallClipLimit) }).strict(),
  z.object({ action: z.literal('stream_clip'), ...mobileCallKey, input_id: z.string().uuid(), asset_id: z.string().uuid() }).strict(),
])
type VoiceRequest = z.infer<typeof mobileVoiceSchema>
type SpeechRequest = Extract<VoiceRequest, { action: 'speech' | 'cancel' }>
type Runtime = Awaited<ReturnType<AccountRuntimes['get']>>
type MobileOwner = `mobile:${string}`
type Clip = { asset: string; event_id: string; text: string }
interface SpeechJob {
  id: string
  eventId: string
  clips: Clip[]
  state: 'pending' | 'completed' | 'failed' | 'cancelled'
  error?: string
  cancelCurrent?: () => void
  expiry: ReturnType<typeof setTimeout>
}

export class MobileCallSpeech {
  private readonly jobs = new Map<string, SpeechJob>()
  private readonly streaming = new MobileCallStream()

  handle(runtime: Runtime, userId: string, sessionId: string, request: VoiceRequest) {
    const calls = runtime.services.voiceCalls, owner = `mobile:${request.pairing_id}` as const
    try {
      switch (request.action) {
        case 'config': return calls.configuration(sessionId, request.call_id, owner)
        case 'open': return this.open(runtime, sessionId, owner, request)
        case 'answer': return this.answer(runtime, sessionId, owner, request.call_id)
        case 'close': return calls.end(sessionId, request.call_id, owner)
        case 'submit': {
          const result = calls.submit(sessionId, request.call_id, request.request_id, request.text, undefined, owner)
          return { input_id: result.inputId, after: runtime.services.repository.events.turnCursor(sessionId, result.turnId) }
        }
        case 'stream': case 'stream_clip': {
          const turn = calls.speechTurn(sessionId, request.call_id, owner, request.input_id)
          return request.action === 'stream'
            ? this.streaming.poll(runtime.services, sessionId, request.input_id, turn, request.after)
            : this.streaming.asset(turn, request.asset_id)
        }
        default: return this.handleSpeech(runtime, userId, sessionId, request, calls.configuration(sessionId).tts_config)
      }
    } catch (error) {
      if (error instanceof VoiceCallRejected) {
        if (error.status === 404) return null
        throw new BodyError(error.status, error.message)
      }
      throw error
    }
  }

  private open(runtime: Runtime, sessionId: string, owner: MobileOwner, request: Extract<VoiceRequest, { action: 'open' }>) {
    const calls = runtime.services.voiceCalls
    const config = calls.configuration(sessionId)
    if (!config.tts_config) throw new BodyError(409, '当前角色尚未配置语音合成')
    if (!config.stt_config) throw new BodyError(409, '当前角色尚未配置语音识别')
    calls.open(sessionId, request.call_id, owner, request.await_answer)
    return { call_id: request.call_id, ...config, supports_streaming_speech: true }
  }

  private answer(runtime: Runtime, sessionId: string, owner: MobileOwner, callId: string) {
    const answer = runtime.services.voiceCalls.answer(sessionId, callId, owner)
    if (answer.state !== 'answered') return answer
    const event = runtime.services.repository.events.messageEvent(sessionId, answer.eventId)
    const message = event && mobileMessage(event)[0]
    if (!message) throw new BodyError(409, '接听回复已不可用，请重新拨打')
    return { ...answer, message }
  }

  private handleSpeech(runtime: Runtime, userId: string, sessionId: string, request: SpeechRequest, tts: number | null) {
    const { repository, speech } = runtime.services
    const key = `${userId}:${request.pairing_id}:${sessionId}`
    const current = this.jobs.get(key)
    if (request.action === 'cancel') {
      if (current?.id === request.job_id) this.cancel(current)
      return { cancelled: current?.id === request.job_id }
    }
    const event = repository.events.messageEvent(sessionId, request.event_id)
    if (!event) return null
    const message = mobileMessage(event)[0]
    if (!message || message.outgoing) return null
    if (tts === null) throw new BodyError(409, '角色尚未配置语音合成')
    if (current?.id === request.job_id) {
      if (current.eventId !== event.id) throw new BodyError(409, '语音任务与回答不匹配')
      current.expiry.refresh()
      return { state: current.state, clips: current.clips, error: current.error }
    }
    if (current?.state === 'pending' || !current && this.jobs.size >= 16)
      throw new BodyError(429, '语音服务忙碌')
    if (current) clearTimeout(current.expiry)
    const expiry = setTimeout(() => {
      const job = this.jobs.get(key)
      if (job?.id === request.job_id) { this.cancel(job); this.jobs.delete(key) }
    }, 90_000)
    expiry.unref()
    const job: SpeechJob = { id: request.job_id, eventId: event.id, clips: [], state: 'pending', expiry }
    this.jobs.set(key, job)
    const segments = message.parts.flatMap(part => part.type === 'text' ? [part.text] : [])
    void this.speak(speech, sessionId, message.id, job, segments, tts)
    return { state: job.state, clips: job.clips }
  }

  private cancel(job: SpeechJob) {
    if (job.state !== 'pending') return
    job.state = 'cancelled'
    try { job.cancelCurrent?.() } catch { /* The session or its runtime may already have closed. */ }
  }

  private async speak(
    speech: Runtime['services']['speech'], sessionId: string, messageId: string, job: SpeechJob,
    segments: string[], configId: number,
  ) {
    try {
      for (const [groupIndex, segment] of segments.entries()) {
        const segmentGroupId = speechStreamKey(messageId, groupIndex)
        for (const [sequence, text] of speechChunksForTTS(segment, 'text_only').entries()) {
          if (job.state !== 'pending') return
          const requestId = randomUUID()
          job.cancelCurrent = () => speech.cancel({ sessionId, requestId })
          const clip = await speech.synthesize({
            sessionId, messageId, segmentGroupId, groupIndex, sequence, text, configId, mode: 'text_only', requestId, intent: 'auto',
          })
          if (job.state === 'pending') job.clips.push({ asset: clip.audio_blob_id, event_id: job.eventId, text: clip.text })
        }
      }
      if (job.state === 'pending') job.state = 'completed'
    } catch (error) {
      if (job.state === 'pending') {
        job.state = 'failed'
        job.error = mobileCallSpeechFailure(error)
      }
    } finally { delete job.cancelCurrent }
  }
}
