import type { JsonValue, VoiceCallAnswer } from '@eden/api'
import { logDiagnostic } from '../logging/index.ts'
import type { ModelService } from '../models/index.ts'
import type { SessionService } from '../sessions/index.ts'
import { generateCallGreeting } from './call-greeting.ts'

const callLifetime = 30 * 60_000
const maxCalls = 32
type CallOwner = 'desktop' | `mobile:${string}` | `esp32:${string}` | `core_call:${string}`
type Accepted = ReturnType<SessionService['start']>
type Call = { sessionId: string; owner: CallOwner; expiresAt: number;
  greeting?: { controller: AbortController; answer: VoiceCallAnswer };
  last?: { requestId: string; text: string; accepted: Accepted; speech: AbortController } }

export class VoiceCallRejected extends Error {
  constructor(readonly status: 404 | 409 | 429, message: string) { super(message) }
}

function configId(value: JsonValue | undefined): number | null {
  const number = typeof value === 'string' && /^[1-9][0-9]*$/.test(value) ? Number(value) : value
  return typeof number === 'number' && Number.isSafeInteger(number) && number > 0 ? number : null
}

function participantRecord(value: JsonValue | undefined): Record<string, JsonValue> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/** Calls stay in memory. Accepted utterances are durable inputs in the existing Agent session. */
export class VoiceCallService {
  private readonly calls = new Map<string, Call>()
  constructor(private readonly sessions: SessionService,
    private readonly models: Pick<ModelService, 'resolve' | 'resolveActorModel'>) {}

  configuration(sessionId: string, callId?: string, owner: CallOwner = 'desktop') {
    const participant = this.session(sessionId, owner).participants[0]
    if (callId) this.assertAnswered(this.call(sessionId, callId, owner))
    const value = participantRecord(participant)
    return { stt_config: configId(value.sttConfigId), tts_config: configId(value.ttsConfigId) }
  }

  open(sessionId: string, callId: string, owner: CallOwner = 'desktop', awaitAnswer = false, opening?: string) {
    const session = this.session(sessionId, owner)
    this.expire()
    const existing = this.calls.get(callId)
    if (existing) this.call(sessionId, callId, owner)
    else {
      if (this.calls.size >= maxCalls) throw new VoiceCallRejected(429, '语音通话服务忙碌')
      const call: Call = { sessionId, owner, expiresAt: Date.now() + callLifetime }
      if (awaitAnswer) this.ring(call, session.participants, session.runtimeOrigin === 'local', opening)
      this.calls.set(callId, call)
    }
    return { callId }
  }

  answer(sessionId: string, callId: string, owner: CallOwner = 'desktop'): VoiceCallAnswer {
    this.session(sessionId, owner)
    const greeting = this.call(sessionId, callId, owner).greeting
    if (!greeting) throw new VoiceCallRejected(409, '此通话没有拨号记录，请重新拨打')
    return greeting.answer
  }

  submit(sessionId: string, callId: string, requestId: string, text: string, environment: JsonValue | undefined, owner: CallOwner = 'desktop') {
    this.session(sessionId, owner)
    const call = this.call(sessionId, callId, owner)
    const greeting = this.assertAnswered(call)
    if (call.last?.requestId === requestId) {
      if (call.last.text !== text) throw new VoiceCallRejected(409, '语音请求标识已用于不同内容')
      return call.last.accepted
    }
    if (this.sessions.isRunning(sessionId)) throw new VoiceCallRejected(409, '请等当前回复结束后再说')
    const accepted = this.sessions.start(sessionId, text, `voice:${callId}:${requestId}`, environment, 'prompt',
      { kind: 'voice_call', ...(greeting ? { greeting } : {}) })
    if (accepted.state !== 'queued') return accepted
    call.last?.speech.abort()
    call.last = { requestId, text, accepted, speech: new AbortController() }
    return accepted
  }

  speechTurn(sessionId: string, callId: string, owner: CallOwner, inputId: string) {
    const participant = this.session(sessionId, owner).participants[0]
    const call = this.call(sessionId, callId, owner)
    this.assertAnswered(call)
    const last = call.last
    if (!last || last.accepted.inputId !== inputId) throw new VoiceCallRejected(404, '该回复不属于当前通话')
    const config = configId(participantRecord(participant).ttsConfigId)
    if (config === null) throw new VoiceCallRejected(409, '角色尚未配置语音合成')
    return { turnId: last.accepted.turnId, signal: last.speech.signal, configId: config }
  }

  end(sessionId: string, callId: string, owner: CallOwner = 'desktop') {
    this.sessions.repository.ownership.assert(sessionId)
    const call = this.calls.get(callId)
    if (!call || call.sessionId !== sessionId || call.owner !== owner) return { closed: false }
    this.remove(callId, call)
    return { closed: true }
  }

  close(): void { for (const [id, call] of this.calls) this.remove(id, call) }

  private ring(call: Call, participants: JsonValue[], local: boolean, opening?: string): void {
    const { sessionId } = call
    if (this.sessions.isRunning(sessionId)) throw new VoiceCallRejected(409, '会话正在回复，请稍后拨打')
    const people = participants.map(participantRecord)
    const participant = people.find(person => configId(person.ttsConfigId) !== null) ?? people[0] ?? {}
    const tts = local || call.owner.startsWith('esp32:') || call.owner.startsWith('core_call:') ? 0 : configId(participant.ttsConfigId)
    if (tts === null) throw new VoiceCallRejected(409, '接听角色尚未配置语音合成')
    const assistant = participant.actorId
    const model = people.length > 1 && (typeof assistant === 'number' || typeof assistant === 'string')
      ? this.models.resolveActorModel(sessionId, assistant) : this.models.resolve(sessionId)
    if (!model) throw new VoiceCallRejected(409, '接听角色尚未配置可用模型')
    const controller = new AbortController()
    const greeting: NonNullable<Call['greeting']> = { controller, answer: { state: 'ringing' } }
    call.greeting = greeting
    const deadline = AbortSignal.timeout(45_000)
    const signal = AbortSignal.any([controller.signal, deadline])
    void this.sessions.runIdleAction(sessionId, signal, combined =>
      generateCallGreeting(this.sessions.repository, sessionId, participant, model, tts, combined, opening), { reportBusy: false }).then(answer => {
      if (!controller.signal.aborted) greeting.answer = answer
    }).catch(error => {
      if (controller.signal.aborted) return
      logDiagnostic({ event: 'voice.call.unanswered', origin: this.sessions.repository.origin, sessionId, error }, 'warn')
      greeting.answer = { state: 'failed', error: deadline.aborted ? '智能体暂时未接听' : '智能体暂时无法接听，请稍后再拨' }
    })
  }

  private assertAnswered(call: Call): string | undefined {
    const answer = call.greeting?.answer
    if (answer?.state === 'ringing') throw new VoiceCallRejected(409, '正在等待智能体接听')
    if (answer?.state === 'failed') throw new VoiceCallRejected(409, answer.error)
    return answer?.text
  }

  private remove(id: string, call: Call): void {
    call.greeting?.controller.abort()
    call.last?.speech.abort()
    this.calls.delete(id)
  }

  private session(sessionId: string, owner: CallOwner) {
    const channel = owner.startsWith('esp32:') ? 'esp32' : owner.startsWith('core_call:') ? 'core_call' : 'app'
    const session = this.sessions.repository.read(sessionId)
    if (session.status !== 'active' || session.archived || session.purpose !== 'user_chat' || session.sourceChannel !== channel)
      throw new VoiceCallRejected(404, '此会话无法开启语音通话')
    if (owner !== 'desktop' && session.participants.length !== 1)
      throw new VoiceCallRejected(409, session.participants.length === 0 ? '当前会话没有可通话的角色' : '手机语音通话目前只支持单角色会话')
    return session
  }

  private call(sessionId: string, callId: string, owner: CallOwner): Call {
    this.expire()
    const call = this.calls.get(callId)
    if (!call || call.sessionId !== sessionId || call.owner !== owner) throw new VoiceCallRejected(409, '语音通话已结束，请重新拨打')
    call.expiresAt = Date.now() + callLifetime
    return call
  }

  private expire(): void {
    const now = Date.now()
    for (const [id, call] of this.calls) if (call.expiresAt <= now) this.remove(id, call)
  }
}
