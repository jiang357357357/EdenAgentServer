import type { SessionRepository } from '../sessions/index.ts'
import type { MonConnectionRepository } from './connection-repository.ts'

const reconciliationMs = 5 * 60_000

/** Wake-up hints only. The persisted destination cursor remains the authority for delivery. */
export class MonSyncQueue {
  private readonly dirty = new Set<string>()
  private readonly retries = new Map<string, number>()
  private reconcileAt = 0
  private readonly unsubscribe: () => void

  constructor(private readonly sessions: SessionRepository, connections: MonConnectionRepository) {
    const events = sessions.events.subscribe(event => this.mark(event.sessionId))
    const bindings = connections.onBindingChange(id => this.mark(id))
    this.unsubscribe = () => { events(); bindings() }
  }

  mark(id: string) { this.dirty.add(id) }

  retry(id: string, deadline: number) { this.retries.set(id, deadline) }

  reconcile() { this.reconcileAt = 0 }

  take(): string[] {
    const now = Date.now()
    if (now >= this.reconcileAt) {
      const rows = this.sessions.database.connection.prepare(`SELECT c.session_id FROM mon_connections c
        JOIN sessions s ON s.id=c.session_id WHERE s.status!='deleted' ORDER BY c.session_id`).all()
      this.reconcileAt = now + reconciliationMs
      this.dirty.clear()
      this.retries.clear()
      return rows.map(row => String(row.session_id))
    }
    for (const [id, deadline] of this.retries) {
      if (deadline <= now) this.mark(id)
    }
    // Snapshot before any await so new events during HTTP delivery survive for the next pass.
    const ids = [...this.dirty]
    this.dirty.clear()
    for (const id of ids) this.retries.delete(id)
    return ids
  }

  close() {
    this.unsubscribe()
    this.dirty.clear()
    this.retries.clear()
  }
}
