import { createHash } from 'node:crypto'
import type { EdenDatabase } from '@eden/store'
import type { MonClient } from '@eden/integrations'
import { OperationFailure, type JsonValue } from '@eden/api'
import { beginProjectionAttempt, existingProjection, failProjection } from './projection-policy.ts'

// A pre-upgrade retry may have cached the first participant. Preserve its ID, content and attempt budget.
function retryPayload(saved: string, body: JsonValue): string {
  if (!body || typeof body !== 'object' || Array.isArray(body) || body.kind !== 'assistant') return saved
  const previous = JSON.parse(saved)
  if (previous.kind !== 'assistant' || previous.external_message_id !== body.external_message_id) {
    throw new OperationFailure('待同步消息标识与原始事件不一致，已暂停同步。', {
      kind: 'projection_identity_mismatch', retryable: false, outcome: 'failed',
    })
  }
  previous.speaker_assistant = body.speaker_assistant
  previous.speaker_character = body.speaker_character
  previous.message_payload.info.speaker = { actorId: body.speaker_assistant, characterID: body.speaker_character }
  return JSON.stringify(previous)
}

export class ProjectionDelivery {
  constructor(private readonly database: EdenDatabase) {}
  async deliver(client: MonClient, sessionId: string, destination: string, eventId: string, remoteId: string,
    kind: 'message' | 'director', body: JsonValue, signal: AbortSignal) {
    const encoded = JSON.stringify(body)
    const db = this.database.connection, id = existingProjection(this.database, sessionId, destination, kind, encoded, createHash('sha256').update(destination + ':' + eventId).digest('hex'))
    db.prepare("INSERT INTO mon_projection_outbox VALUES(?,?,?,?,?,'pending',NULL,NULL,?,?) ON CONFLICT(id) DO NOTHING")
      .run(id, sessionId, destination, kind, encoded, Date.now(), Date.now())
    const record = db.prepare('SELECT state,payload_json FROM mon_projection_outbox WHERE id=?').get(id)!
    if (record.state === 'applied') return
    beginProjectionAttempt(this.database, id)
    const saved = String(record.payload_json)
    const payload = kind === 'message' && saved !== encoded ? retryPayload(saved, body) : saved
    if (payload !== saved) db.prepare('UPDATE mon_projection_outbox SET payload_json=? WHERE id=?').run(payload, id)
    db.prepare("UPDATE mon_projection_outbox SET state='running',updated_at=? WHERE id=?").run(Date.now(), id)
    try {
      const response = await client.post(`/api/agent/sessions/${remoteId}/${kind === 'message' ? 'messages' : 'director-runs'}/`, JSON.parse(payload), signal)
      if (response && typeof response === 'object' && !Array.isArray(response) && response.sync_status === 'failed') {
        throw new OperationFailure(`Core 明确拒绝同步：${JSON.stringify(response).slice(0, 4096)}`, { kind: 'projection_rejected', retryable: false, outcome: 'failed' })
      }
      if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('Invalid Core message projection response')
      db.prepare("UPDATE mon_projection_outbox SET state='applied',error=NULL,updated_at=? WHERE id=?").run(Date.now(), id)
    } catch (error) {
      failProjection(this.database, id, error)
      throw error
    }
  }
}
