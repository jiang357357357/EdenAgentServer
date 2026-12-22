import { randomUUID } from 'node:crypto'
import { modelParticipant, speechChunksForTTS, type JsonValue, type VoiceCallAnswer } from '@eden/api'
import { completeTextIsolated, type RuntimeModel } from '@eden/runtime-pi'
import { characterContext, characterIdentity, identityPrompt } from '../../model-prompts/character-identity.ts'
import { modelEnvironmentContext } from '../../model-prompts/environment.ts'
import { VOICE_CALL_GREETING, VOICE_CALL_OUTBOUND_GREETING } from '../../model-prompts/voice-call.ts'
import { runtimeDiagnosticLogger } from '../logging/index.ts'
import { conversationWindow, type SessionRepository } from '../sessions/index.ts'

export type CallGreeting = Extract<VoiceCallAnswer, { state: 'answered' }>

export async function generateCallGreeting(repository: SessionRepository, sessionId: string, participant: Record<string, JsonValue>,
  model: RuntimeModel, configId: number, signal: AbortSignal, suggestedOpening?: string): Promise<CallGreeting> {
  const session = repository.read(sessionId)
  const projected = modelParticipant(participant)
  const systemPrompt = identityPrompt(characterIdentity(projected), suggestedOpening ? VOICE_CALL_OUTBOUND_GREETING : VOICE_CALL_GREETING, { participant: characterContext(projected) })
  const events = repository.events.messages(sessionId, undefined, 24).items
  const recent = conversationWindow(repository.modelHistory(events.map(event => event.payload), sessionId), 6000)
  const text = speechChunksForTTS(await completeTextIsolated({
    model: { ...model, maxTokens: Math.min(model.maxTokens, 192), reasoning: 'off' },
    systemPrompt, text: JSON.stringify({ environment: modelEnvironmentContext(session.environment), recent, suggestedOpening }), signal,
    diagnostic: runtimeDiagnosticLogger({ origin: repository.origin, operation: 'voice.call.greeting' }),
    record: async () => { /* The dialing request has no user turn or persistent model snapshot. */ },
  }), 'text_only').join(' ').trim()
  if (!text) throw new Error('智能体没有返回可朗读的开场白')
  signal.throwIfAborted()
  const messageId = randomUUID(), timestamp = Date.now()
  const event = repository.events.append(sessionId, randomUUID(), 'agent.message_end', {
    type: 'message_end', messageId,
    message: { role: 'assistant', timestamp, content: [{ type: 'text', text }], speaker: {
      actorId: participant.actorId ?? null, actorName: participant.actorName ?? null,
      characterID: participant.characterId ?? null, characterName: participant.characterName ?? null, ttsConfigID: configId,
    } },
  })
  return { state: 'answered', text, eventId: event.id, messageId, configId }
}
