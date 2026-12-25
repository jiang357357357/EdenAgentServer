import { randomUUID } from 'node:crypto'
import { completeTextIsolated, TextCompletionError } from '@eden/runtime-pi'
import type { RuntimeModel } from '@eden/runtime-pi'
import { modelParticipant, toJson, type DirectorBeat, type DirectorPlan, type JsonValue } from '@eden/api'
import { characterIdentity } from '../../model-prompts/character-identity.ts'
import { PARTICIPATION_RULES } from '../../model-prompts/participation.ts'
import type { SessionInput, SessionRepository } from '../sessions/index.ts'
import type { DirectorParticipant } from './roster.ts'

export interface ParticipationContext {
  trigger: 'user' | 'peer' | 'invitation' | 'timer'
  ownReplies: number
  members: { actorId: string | number; name: string }[]
}

export function parseDecision(word: string) {
  if (word === 'reply' || word === 'reply_follow' || word === 'wait') return word
  const delay = /^wait ([1-5])$/.exec(word)
  return delay ? Number(delay[1]) : 'invalid'
}

export function speakerBeat(actor: DirectorParticipant, follow: boolean): DirectorBeat {
  return { actorId: actor.actorId, intent: follow ? '自然承接公开讨论，避免重复' : '直接回应用户',
    speechAct: follow ? 'react' : 'respond', addressTo: 'user' }
}

export function autonomousPlan(beat: DirectorBeat): DirectorPlan {
  return { planID: randomUUID(), source: 'autonomous', beats: [beat],
    scene: { domain: 'general', interactionType: 'conversation', confidence: 0, summary: '自主参与' },
    execution: { mode: 'ensemble', leadActorId: beat.actorId, observationStrategy: 'on_demand' } }
}

export async function participation(sessions: SessionRepository, input: SessionInput, actor: DirectorParticipant,
  participant: JsonValue, model: RuntimeModel, conversation: JsonValue[], previousReplies: number, parent: AbortSignal, context: ParticipationContext) {
  parent.throwIfAborted()
  let usage: JsonValue = null
  let diagnostic: string | undefined
  sessions.events.append(input.sessionId, input.turnId, 'companion.participation.started',
    { actorId: actor.actorId, trigger: context.trigger })
  const signal = AbortSignal.any([parent, AbortSignal.timeout(12000)])
  const decision = await completeTextIsolated({ model: { ...model, maxTokens: Math.min(model.maxTokens, 256) }, signal,
    onUsage: async value => { usage = value },
    systemPrompt: PARTICIPATION_RULES,
    text: JSON.stringify({ identity: characterIdentity(modelParticipant(participant)), name: actor.actorName || actor.characterName,
      ...context, signature: actor.signature, userMessage: input.text, previousReplies, recentConversation: conversation }),
    record: async snapshot => { sessions.events.append(input.sessionId, input.turnId, 'companion.participation.request', snapshot) },
  }).then(raw => {
    const word = raw.trim().toLowerCase()
    const choice = parseDecision(word)
    // Never persist free-form model prose or hidden reasoning in public diagnostics.
    if (choice === 'invalid' && raw.length <= 96 && /^(?:reply(?:_follow)?|wait|action|decision|回复|等待|沉默|发言|参与|选择|[\s0-9{}"'：:，。,!.！?？*_`-])+$/iu.test(raw)) diagnostic = raw
    return choice
  }).catch(error => {
    parent.throwIfAborted()
    if (!(error instanceof TextCompletionError) && error !== signal.reason) throw error
    return signal.aborted ? 'timeout' : 'failed'
  })
  parent.throwIfAborted()
  sessions.events.append(input.sessionId, input.turnId, 'companion.participation.result', toJson({
    actorId: actor.actorId, trigger: context.trigger, usage, raw: diagnostic,
    decision: typeof decision === 'number' ? 'wait' : decision,
    ...(typeof decision === 'number' ? { seconds: decision } : {}) }))
  return decision
}
