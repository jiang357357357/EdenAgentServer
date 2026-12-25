import { modelContextUsage, type GroupRound } from '@eden/api'
import type { SessionRepository } from '../sessions/index.ts'

type Entry = GroupRound['events'][number]
type Row = { kind: string; payload_json: string; created_at: number }
function usageOf(payload: unknown): Entry['usage'] {
  const info = modelContextUsage(payload)
  if (!info) return
  const b: Record<string, unknown> = info.tokenBreakdown
  const result: NonNullable<Entry['usage']> = { input: info.tokenBreakdown.providerInput,
    output: info.tokenBreakdown.providerOutput, cache: info.tokenBreakdown.cacheRead }
  for (const key of ['character','skills','system','tools','history'] as const) {
    const value = b[key]
    if (typeof value === 'number') result[key] = value
  }
  return result
}

function markFallback(pending: Entry | undefined, id: string) {
  if (pending?.id === id && ['invalid','timeout','failed'].includes(pending.decision ?? '')) pending.fallback = true
}

function project(round: GroupRound, rows: Row[], start: number) {
  const modern = rows.some(row => row.kind === 'companion.round.started')
  let pending: Entry | undefined
  for (const row of rows) {
    const p = JSON.parse(row.payload_json)
    const at = Math.max(0, row.created_at - start)
    if (row.kind === 'companion.round.started') { round.text = p.preview; continue }
    const id = String(p.actorId ?? p.actor?.actorId ?? p.speaker?.actorId)
    if (!round.members.some(member => member.id === id)) continue
    const add = (kind: Entry['kind'], data: Partial<Entry> = {}) => round.events.push({ at, id, kind, ...data })
    switch (row.kind) {
      case 'companion.participation.started':
        add('checking', { trigger: p.trigger }); break
      case 'companion.participation.result':
        pending = { at, id, kind: 'decision', decision: p.decision, seconds: p.seconds,
          trigger: p.trigger, raw: p.raw, usage: usageOf(p) }
        round.events.push(pending)
        break
      case 'companion.speaker.started':
        markFallback(pending, id)
        pending = undefined
        add('speaking'); break
      case 'model.response':
        add(p.stopReason === 'error' ? 'error' : 'usage', { usage: usageOf(p) }); break
      case 'companion.speaker.finished':
        if (!modern) {
          const last = [...round.events].reverse().find(e => e.id === id && e.kind === 'usage')
          add('finished', last ? { at: last.at } : {})
        }
        break
      case 'companion.speaker.generated':
        add('finished'); break
    }
  }
}

function membersOf(metadata: string): GroupRound['members'] {
  const { participants, companion } = JSON.parse(metadata)
  return participants.map((p: { actorId: string | number; actorName?: string; characterName?: string; avatarUrl?: string }) => {
    const id = String(p.actorId)
    const model = companion?.actors?.find((a: { actorId: string }) => String(a.actorId) === id)?.model
    return { id, name: p.actorName || p.characterName || id, avatar: p.avatarUrl || undefined,
      model: model?.id, limit: model?.contextWindow }
  })
}

export function readGroupRound(repository: SessionRepository, sessionId: string, number?: number): GroupRound | null {
  repository.readMetadata(sessionId)
  const db = repository.database.connection
  // Only walk indexed boundaries. Never load model requests, prompts or checkpoints into the report.
  const starts = db.prepare(`SELECT e.turn_id,e.created_at,json_extract(e.payload_json,'$.inputId') input_id
    FROM events e INDEXED BY events_session_kind_seq WHERE e.session_id=? AND e.kind='turn.started'
    AND EXISTS (SELECT 1 FROM events a INDEXED BY events_session_turn_kind_seq
      WHERE a.session_id=e.session_id AND a.turn_id=e.turn_id AND a.kind IN
      ('companion.round.started','companion.director.started','companion.participation.result'))
    ORDER BY e.seq`).all(sessionId)
  const index = number ?? starts.length
  const start = starts[index - 1]
  if (!start) return null
  const id = String(start.turn_id)
  const input = db.prepare(`SELECT i.metadata_json,substr(i.text,1,160) preview,t.state,t.updated_at FROM inputs i
    JOIN turns t ON t.id=i.turn_id AND t.session_id=i.session_id WHERE i.id=? AND i.session_id=? AND i.turn_id=?`)
    .get(start.input_id!, sessionId, id)
  if (!input) return null
  const state = input.state === 'running' || input.state === 'completed' || input.state === 'failed' ? input.state : 'interrupted'
  const begin = Number(start.created_at)
  const round: GroupRound = { id, number: index, total: starts.length, state, text: String(input.preview),
    elapsed: Math.max(0, (state === 'running' ? Date.now() : Number(input.updated_at)) - begin),
    members: membersOf(String(input.metadata_json)), events: [] }
  const rows = db.prepare(`SELECT kind,created_at,payload_json FROM events INDEXED BY events_session_turn_kind_seq
    WHERE session_id=? AND turn_id=? AND kind IN ('companion.round.started','companion.participation.started',
    'companion.participation.result','companion.speaker.started','companion.speaker.generated','companion.speaker.finished',
    'model.response') ORDER BY seq`).all(sessionId, id)
  project(round, rows as Row[], begin)
  round.events.sort((a,b) => a.at - b.at)
  return round
}
