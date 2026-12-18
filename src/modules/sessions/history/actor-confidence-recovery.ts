import { parseStoredIdentity } from '@eden/store'
import { storedActorSql } from '@eden/store'
import { isDeepStrictEqual } from 'node:util'
import { directorBeatSchema, directorExecutionSchema, directorSceneSchema } from '@eden/api'
import type { DirectorPlan, JsonValue, RuntimeCheckpoint } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { repairActorTurnConfidence, type ActorTurnEvidence } from '../../../model-prompts/actors.ts'

const object = (value: JsonValue | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : undefined
const sameActor = (beat: DirectorPlan['beats'][number], expected: string) => String(beat.actorId) === expected

function planConfidence(serialized: string, evidence: ActorTurnEvidence, beatIndex?: number): number | undefined {
  const plan = object(parseStoredIdentity(serialized) as JsonValue)
  const scene = directorSceneSchema.safeParse(plan?.scene)
  const execution = directorExecutionSchema.safeParse(plan?.execution)
  if (!scene.success || !execution.success || !isDeepStrictEqual(execution.data, evidence.execution)) return undefined
  const { confidence, ...identity } = scene.data
  if (!isDeepStrictEqual(identity, evidence.scene) || !Array.isArray(plan?.beats)) return undefined
  const beats = beatIndex === undefined ? plan.beats : [plan.beats[beatIndex]]
  return beats.some(beat => {
    const parsed = directorBeatSchema.safeParse(beat)
    return parsed.success && isDeepStrictEqual(parsed.data, evidence.beat)
  }) ? confidence : undefined
}

function directorEvidence(database: EdenDatabase, sessionId: string, actorId?: string) {
  const db = database.connection
  const linked = db.prepare(`SELECT DISTINCT r.id,r.run_json,json_extract(e.payload_json,'$.actor.beatIndex') AS beat_index
    FROM events e JOIN director_runs r ON r.session_id=e.session_id AND r.turn_id=e.turn_id
      AND r.id=json_extract(e.payload_json,'$.actor.planID')
    WHERE e.session_id=? AND e.kind IN ('actor.runtime.message_start','actor.runtime.message_end')
      AND json_extract(e.payload_json,'$.message.role')='user'
      AND json_extract(e.payload_json,'$.message.timestamp')=?
      AND CAST(${storedActorSql('e.payload_json')} AS TEXT)=? LIMIT 2`)
  const historical = db.prepare(`SELECT r.run_json FROM director_runs r WHERE r.session_id=? AND r.created_at<=?
    AND EXISTS (SELECT 1 FROM inputs i WHERE i.session_id=r.session_id AND i.turn_id=r.turn_id AND i.text=?)`)
  const cache = new Map<string, number | undefined>()
  return (evidence: ActorTurnEvidence, timestamp: number): number | undefined => {
    const expected = actorId ?? String(evidence.beat.actorId)
    if (!sameActor(evidence.beat, expected)) return undefined
    const key = JSON.stringify([timestamp, evidence])
    if (cache.has(key)) return cache.get(key)
    const exact = linked.all(sessionId, timestamp, expected)
    let confidence: number | undefined
    if (exact.length === 1 && typeof exact[0]!.beat_index === 'number')
      confidence = planConfidence(String(exact[0]!.run_json), evidence, exact[0]!.beat_index)
    else if (!exact.length) {
      const matches = historical.all(sessionId, timestamp, evidence.userMessage)
        .map(row => planConfidence(String(row.run_json), evidence)).filter(value => value !== undefined)
      if (matches.length === 1) confidence = matches[0]
    }
    cache.set(key, confidence)
    return confidence
  }
}

/** Apply the repair before history projection can attempt to parse a corrupt actor instruction. */
export function recoverActorConfidence(database: EdenDatabase, checkpoint: RuntimeCheckpoint, actorId?: string): RuntimeCheckpoint {
  let evidence: ReturnType<typeof directorEvidence> | undefined
  const visit = (entry: JsonValue): JsonValue => {
    if (Array.isArray(entry)) {
      const next = entry.map(visit)
      return next.every((item, index) => item === entry[index]) ? entry : next
    }
    const fields = object(entry)
    if (!fields) return entry
    if (fields.role === 'user' && typeof fields.timestamp === 'number') {
      const timestamp = fields.timestamp
      const repair = (text: string) => repairActorTurnConfidence(text, candidate =>
        (evidence ??= directorEvidence(database, checkpoint.sessionId, actorId))(candidate, timestamp))
      const content = fields.content
      if (typeof content === 'string') {
        const text = repair(content)
        return text === content ? entry : { ...fields, content: text }
      }
      if (Array.isArray(content)) {
        const next = content.map(block => {
          const part = object(block)
          if (part?.type !== 'text' || typeof part.text !== 'string') return block
          const text = repair(part.text)
          return text === part.text ? block : { ...part, text }
        })
        if (next.some((block, index) => block !== content[index])) return { ...fields, content: next }
      }
    }
    return visitCheckpointFields(fields, visit)
  }
  const entries = visit(checkpoint.entries) as JsonValue[]
  return entries === checkpoint.entries ? checkpoint : { ...checkpoint, entries }
}

function visitCheckpointFields(fields: Record<string, JsonValue>, visit: (entry: JsonValue) => JsonValue): JsonValue {
  let next = fields
  for (const key of ['message', 'retainedTail']) {
    if (fields[key] === undefined) continue
    const value = visit(fields[key]!)
    if (value !== fields[key]) next = { ...next, [key]: value }
  }
  const data = fields.customType === 'eden.transient_input' ? object(fields.data) : undefined
  if (data?.message !== undefined) {
    const message = visit(data.message)
    if (message !== data.message) next = { ...next, data: { ...data, message } }
  }
  return next
}
