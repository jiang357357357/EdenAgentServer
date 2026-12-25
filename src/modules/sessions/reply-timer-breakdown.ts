import type { ReplyTimerBreakdown, ReplyTimerTurn } from '@eden/api'
import { advancePhase, emptyBreakdown, finishBreakdown, timerPhaseKinds } from '@eden/api/timing'
import type { EdenDatabase } from '@eden/store'

/** Replay only indexed timing boundaries, without loading model or tool bodies into JS. */
export function readReplyTimerBreakdown(database: EdenDatabase, sessionId: string,
  turn: ReplyTimerTurn | null, observedAt: number): ReplyTimerBreakdown {
  let result = emptyBreakdown()
  if (!turn) return result
  const query = database.connection.prepare(`SELECT seq,created_at,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,
      CASE WHEN kind LIKE 'operation.%' THEN '$.callId' ELSE '$.requestId' END) END AS id,
    CASE WHEN json_valid(payload_json) THEN json_extract(payload_json,
      CASE WHEN kind='model.request' THEN '$.timing' ELSE '$.stage' END) END AS stage
    FROM events INDEXED BY events_session_turn_kind_seq
    WHERE session_id=? AND turn_id=? AND kind=? ORDER BY seq`)
  query.setReadBigInts(true)
  const rows = [...timerPhaseKinds].flatMap(kind => query.all(sessionId, turn.turnId, kind).map(row => ({
    seq: row.seq as bigint, time: Number(row.created_at), id: row.id, stage: row.stage, kind,
  }))).sort((a, b) => a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0)
  const end = turn.finishedAt ?? observedAt
  for (const row of rows) {
    if (!Number.isSafeInteger(row.time) || row.time < turn.startedAt || row.time > end) continue
    result = advancePhase(result, row.kind, row.id, row.stage, row.time)
  }
  result.turnElapsedMs = Math.max(0, end - turn.startedAt)
  return turn.finishedAt === undefined ? result : finishBreakdown(result, end)
}
