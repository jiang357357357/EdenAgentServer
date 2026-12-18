import { storedActorSql } from '@eden/store'
import type { DurableEvent, JsonValue } from '@eden/api'
import { streamCompactedEvent, streamCompactedPayloadSchema } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import { messageNotDeletedSql } from './history/message-visibility.ts'

interface SequenceSpan { first: bigint; last: bigint }

/** Keep the newest independent snapshot during a turn, then retire its replay-only updates at the terminal event. */
export class StreamRetention {
  constructor(private readonly database: EdenDatabase) {}

  checkpoint(event: DurableEvent, messageId: string): void {
    if (event.turnId) this.retire(event.sessionId, event.turnId, messageId, BigInt(event.seq) - 1n)
  }

  latestDrafts(sessionId: string): bigint[] {
    const statement = this.database.connection.prepare(`WITH recent_turn AS (
      SELECT turn_id FROM events WHERE session_id=? AND kind='turn.started' ORDER BY seq DESC LIMIT 1
    ) SELECT MAX(candidate.seq) AS seq FROM events AS candidate
    WHERE candidate.session_id=? AND candidate.turn_id=(SELECT turn_id FROM recent_turn)
      AND candidate.kind='agent.message_update' AND json_type(candidate.payload_json,'$.messageId')='text'
      AND ${messageNotDeletedSql}
      AND NOT EXISTS (SELECT 1 FROM events AS newer WHERE newer.session_id=candidate.session_id
        AND newer.turn_id=candidate.turn_id AND newer.seq>candidate.seq
        AND newer.kind IN ('agent.message_end','agent.stream_reset','agent.retry_scheduled') AND (
          (newer.kind='agent.message_end' AND json_extract(newer.payload_json,'$.messageId')=json_extract(candidate.payload_json,'$.messageId'))
          OR ((newer.kind='agent.stream_reset' OR (newer.kind='agent.retry_scheduled' AND json_extract(newer.payload_json,'$.operation')='model'))
            AND CAST(${storedActorSql('newer.payload_json')} AS TEXT) IS CAST(${storedActorSql('candidate.payload_json')} AS TEXT))
        )) GROUP BY json_extract(candidate.payload_json,'$.messageId') ORDER BY seq`)
    statement.setReadBigInts(true)
    return statement.all(sessionId, sessionId).map(row => row.seq as bigint)
  }

  finish(boundary: DurableEvent, snapshot: (seq: bigint) => JsonValue): void {
    const { sessionId, turnId } = boundary
    if (!turnId) return
    const statement = this.database.connection.prepare(`WITH drafts AS (
      SELECT json_extract(payload_json,'$.messageId') AS message_id, MAX(seq) AS latest, COUNT(*) AS updates
      FROM events WHERE session_id=? AND turn_id=? AND kind='agent.message_update' AND seq<?
        AND json_type(payload_json,'$.messageId')='text' GROUP BY message_id
    ) SELECT drafts.*, EXISTS (
      SELECT 1 FROM events AS final WHERE final.session_id=? AND final.turn_id=?
        AND final.kind='agent.message_end' AND final.seq>drafts.latest AND final.seq<?
        AND json_extract(final.payload_json,'$.messageId')=drafts.message_id
        AND json_array_length(final.payload_json,'$.message.content')>0
    ) AS finalized FROM drafts`)
    statement.setReadBigInts(true)
    const seq = BigInt(boundary.seq)
    for (const row of statement.all(sessionId, turnId, seq, sessionId, turnId, seq)) {
      const latest = row.latest as bigint
      if (row.finalized === 1n) this.retire(sessionId, turnId, String(row.message_id), latest)
      else if (row.updates !== 1n) {
        const full = snapshot(latest)
        this.database.connection.prepare('UPDATE events SET payload_json=? WHERE session_id=? AND seq=?')
          .run(JSON.stringify(full), sessionId, latest)
        this.retire(sessionId, turnId, String(row.message_id), latest - 1n)
      }
    }
  }

  private retire(sessionId: string, turnId: string, messageId: string, through: bigint): void {
    const statement = this.database.connection.prepare(`SELECT seq FROM events WHERE session_id=? AND turn_id=?
      AND kind='agent.message_update' AND seq<=? AND json_extract(payload_json,'$.messageId')=? ORDER BY seq`)
    statement.setReadBigInts(true)
    const spans: SequenceSpan[] = []
    for (const row of statement.all(sessionId, turnId, through, messageId)) {
      const seq = row.seq as bigint, previous = spans.at(-1)
      if (previous && previous.last + 1n === seq) previous.last = seq
      else spans.push({ first: seq, last: seq })
    }
    for (const span of spans) this.replaceSpan(sessionId, turnId, span)
  }

  private replaceSpan(sessionId: string, turnId: string, { first, last }: SequenceSpan): void {
    const db = this.database.connection
    const adjacent = db.prepare('SELECT payload_json FROM events WHERE session_id=? AND turn_id=? AND seq=? AND kind=?')
      .get(sessionId, turnId, first - 1n, streamCompactedEvent)
    const firstSeq = adjacent ? streamCompactedPayloadSchema.parse(JSON.parse(String(adjacent.payload_json))).firstSeq : String(first)
    const removeFrom = adjacent ? first - 1n : first
    db.prepare('DELETE FROM events WHERE session_id=? AND seq>=? AND seq<?').run(sessionId, removeFrom, last)
    db.prepare('UPDATE events SET kind=?,payload_json=? WHERE session_id=? AND seq=?')
      .run(streamCompactedEvent, JSON.stringify({ firstSeq }), sessionId, last)
  }
}
