import { randomUUID } from 'node:crypto'
import type { EdenDatabase } from '@eden/store'
import { SessionEvents } from '../session-events.ts'
import type { AcceptedInput } from '../contracts.ts'

type SignalKind = 'steer' | 'follow_up' | 'queued_steer'

export class SignalRepository {
  constructor(private readonly database: EdenDatabase, private readonly events: SessionEvents) {}

  existing(id: string | undefined, sessionId: string, turnId: string | undefined, kind: SignalKind, text: string): AcceptedInput | undefined {
    if (!id) return undefined
    if (!turnId && kind !== 'queued_steer') throw new Error('提交插话消息 ID 时必须指定目标回合。')
    const row = this.database.connection.prepare('SELECT * FROM input_signals WHERE id=?').get(id)
    if (!row) return undefined
    if (row.session_id !== sessionId || row.kind !== kind || row.text !== text || (kind !== 'queued_steer' && row.turn_id !== turnId))
      throw new Error('插话消息 ID 已用于其他输入。')
    if (row.state === 'interrupted' || row.state === 'rejected') {
      if (kind === 'queued_steer') return undefined
      throw new Error('这条插话未送达。')
    }
    return { sessionId, turnId: String(row.turn_id), inputId: id, state: 'queued' }
  }

  create(sessionId: string, turnId: string, kind: SignalKind, text: string, id: string = randomUUID()): string {
    const event = this.database.transaction(() => {
      const row = this.database.connection.prepare("SELECT COUNT(*) AS count FROM input_signals WHERE session_id=? AND state IN ('accepted','injected')").get(sessionId)
      if (Number(row?.count) >= 64) throw new Error('Session signal queue is full')
      if (kind === 'queued_steer') this.database.connection.prepare("DELETE FROM input_signals WHERE id=? AND session_id=? AND kind='queued_steer' AND state IN ('rejected','interrupted')").run(id, sessionId)
      this.database.connection.prepare('INSERT INTO input_signals VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, sessionId, turnId, kind, text, 'accepted', Date.now())
      return this.events.insert(sessionId, turnId, 'input.signal.accepted', { inputId: id, kind, text })
    })
    this.events.publish(event)
    return id
  }

  setState(id: string, turnId: string, state: 'injected' | 'rejected'): void {
    const event = this.database.transaction(() => {
      const row = this.database.connection.prepare("UPDATE input_signals SET state=? WHERE id=? AND turn_id=? AND state='accepted' RETURNING session_id").get(state, id, turnId)
      return row ? this.events.insert(String(row.session_id), turnId, `input.signal.${state}`, { inputId: id }) : undefined
    })
    if (event) this.events.publish(event)
  }

  consume(sessionId: string, turnId: string, id: string): boolean {
    const event = this.database.transaction(() => {
      const row = this.database.connection.prepare("UPDATE input_signals SET state='consumed' WHERE id=? AND session_id=? AND turn_id=? AND state IN ('accepted','injected') RETURNING kind").get(id, sessionId, turnId)
      if (!row) return undefined
      if (row.kind === 'queued_steer') this.database.connection.prepare("UPDATE inputs SET state='completed' WHERE id=? AND session_id=? AND state='queued'").run(id, sessionId)
      return this.events.insert(sessionId, turnId, 'input.signal.consumed', { inputId: id })
    })
    if (!event) return false
    this.events.publish(event)
    return true
  }

  interrupt(turnId?: string): void {
    const rows = turnId ? this.database.connection.prepare("SELECT * FROM input_signals WHERE turn_id=? AND state IN ('accepted','injected')").all(turnId) :
      this.database.connection.prepare("SELECT * FROM input_signals WHERE state IN ('accepted','injected')").all()
    for (const row of rows) {
      const event = this.database.transaction(() => {
        this.database.connection.prepare("UPDATE input_signals SET state='interrupted' WHERE id=?").run(row.id!)
        return this.events.insert(String(row.session_id), String(row.turn_id), 'input.signal.interrupted', { inputId: String(row.id) })
      })
      this.events.publish(event)
    }
  }
}
