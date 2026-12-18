import type { TestContext } from 'node:test'
import { EdenDatabase } from '@eden/store'
import type { JsonValue } from '@eden/api'
import { MonClient } from '@eden/integrations'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { MonConnectionRepository } from '../../../src/modules/mon/connection-repository.ts'
import { MonSessionProjection } from '../../../src/modules/mon/session-projection.ts'
import { MonSyncWorker } from '../../../src/modules/mon/sync-worker.ts'

export function fixture(context: TestContext) {
  const database = new EdenDatabase(':memory:', 'mon')
  const sessions = new SessionRepository(database, 'mon')
  const connections = new MonConnectionRepository(database)
  const projection = new MonSessionProjection(sessions)
  const worker = new MonSyncWorker(sessions, connections, projection)
  const calls: { method: string; path: string; body: JsonValue }[] = []
  context.mock.method(globalThis, 'fetch', () => { throw new Error('Network is forbidden in this test') })
  context.mock.method(MonClient.prototype, 'post', async (path: string, body: JsonValue) => {
    calls.push({ method: 'POST', path, body })
    return new URL(path, 'http://core').pathname === '/api/agent/sessions/' ? { id: 17 } : { sync_status: 'synced' }
  })
  context.mock.method(MonClient.prototype, 'put', async (path: string, body: JsonValue) => {
    calls.push({ method: 'PUT', path, body })
    return {}
  })
  context.after(async () => { await worker.close(); database.close() })
  const create = (participants: JsonValue[]) => {
    const session = sessions.create('Fixture session', participants)
    database.transaction(() => connections.saveInTransaction(session.id, { coreBaseUrl: 'http://127.0.0.1:1', coreToken: 'fixture-token' }))
    return session
  }
  const progress = (sessionId: string) => database.connection.prepare('SELECT * FROM mon_sync_progress WHERE session_id=?').get(sessionId)!
  return { database, sessions, connections, projection, worker, calls, create, progress }
}
