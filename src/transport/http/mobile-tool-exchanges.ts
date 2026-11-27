import type { DurableEvent } from '@eden/api'
import type { SessionRepository } from '../../modules/sessions/index.ts'
import { clipTrace, mobileMessage, record, type MobileMessage } from './mobile-messages.ts'

type CallsByTurn = Map<string, Set<string>>

function includeCall(calls: CallsByTurn, turnId: string | null | undefined, callId: unknown) {
  if (!turnId || typeof callId !== 'string' || !callId) return
  const ids = calls.get(turnId) ?? new Set<string>()
  ids.add(callId)
  calls.set(turnId, ids)
}

function completedCallId(event: DurableEvent) {
  if (event.kind !== 'agent.message_end') return undefined
  const payload = record(event.payload)
  const message = record(payload.message)
  if (payload.hidden === true || message.display === false || message.internalHandoff === true) return undefined
  return message.role === 'toolResult' && typeof message.toolCallId === 'string' ? message.toolCallId : undefined
}

function resultFields(event: DurableEvent) {
  const message = record(record(event.payload).message)
  const error = record(message.error)
  const blocks = Array.isArray(message.content) ? message.content : []
  const text = blocks.flatMap(raw => {
    const block = record(raw)
    return block.type === 'text' && typeof block.text === 'string' ? [block.text] : []
  }).join('\n')
  const failed = message.isError === true || message.success === false
  const output = failed && typeof error.message === 'string' ? error.message : text
  const status = failed ? error.code === 'aborted' ? 'aborted' : 'error' : 'completed'
  return { status, ...(output.trim() ? { output: clipTrace(output) } : {}) } as const
}

export function mobileMessagesWithTools(
  events: SessionRepository['events'], sessionId: string, source: DurableEvent[],
  stream?: { through: string; running: boolean },
): MobileMessage[] {
  const completed = new Map<string, Set<string>>()
  if (stream) {
    for (const event of source) includeCall(completed, event.turnId, completedCallId(event))
  }
  const owners = events.toolMessageEvents(sessionId, completed, 'assistant', stream?.through)
  const snapshots = new Map(owners.map(event => [event.id, event]))
  for (const event of source) snapshots.set(event.id, event)
  const messages = [...snapshots.values()]
    .sort((a, b) => a.seq.length - b.seq.length || a.seq.localeCompare(b.seq))
    .flatMap(event => mobileMessage(event))

  const calls = new Map<string, Set<string>>()
  for (const message of messages) {
    for (const part of message.parts) {
      if (part.type === 'tool') includeCall(calls, message.turn_id, part.call_id)
    }
  }
  const results = new Map<string, Map<string, ReturnType<typeof resultFields>>>()
  for (const event of events.toolMessageEvents(sessionId, calls, 'toolResult', stream?.through)) {
    const callId = completedCallId(event)
    if (!event.turnId || !callId) continue
    const turn = results.get(event.turnId) ?? new Map()
    turn.set(callId, resultFields(event))
    results.set(event.turnId, turn)
  }
  return messages.map(message => {
    const turn = message.turn_id ? results.get(message.turn_id) : undefined
    return {
      ...message,
      parts: message.parts.map(part => {
        if (part.type !== 'tool') return part
        const { call_id, ...visible } = part
        const result = call_id ? turn?.get(call_id) : undefined
        return { ...visible, ...(result ?? (stream?.running ? { status: 'running' as const } : {})) }
      }),
    }
  })
}
