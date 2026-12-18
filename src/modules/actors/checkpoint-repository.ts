import { actorIdSchema, runtimeCheckpointSchema } from '@eden/api'
import type { RuntimeCheckpoint } from '@eden/api'
import type { SessionRepository } from '../sessions/index.ts'
import { RuntimePersistenceError, assertRuntimeCheckpoint } from '@eden/runtime-pi'

export class ActorCheckpointRepository {
  constructor(private readonly sessions: SessionRepository) {}

  read(sessionId: string, actorId: string | number): RuntimeCheckpoint | undefined {
    this.sessions.assertContextReady(sessionId)
    const id = String(actorIdSchema.parse(actorId))
    try {
      const row = this.sessions.database.connection.prepare('SELECT checkpoint_json FROM actor_checkpoints WHERE session_id=? AND actor_id=?')
        .get(sessionId, id)
      return row ? this.sessions.restoreModelCheckpoint(this.sessions.checkpointStorage.decode(sessionId, String(row.checkpoint_json), id), id) : undefined
    } catch (error) { throw new RuntimePersistenceError('角色检查点读取失败', error) }
  }

  assertRecoverable(sessionId: string): void {
    this.sessions.assertContextReady(sessionId)
    try {
      const rows = this.sessions.database.connection.prepare('SELECT actor_id,checkpoint_json FROM actor_checkpoints WHERE session_id=?').all(sessionId)
      for (const row of rows) {
        const id = String(row.actor_id)
        const checkpoint = this.sessions.checkpointStorage.decode(sessionId, String(row.checkpoint_json), id)
        assertRuntimeCheckpoint(this.sessions.restoreModelCheckpoint(checkpoint, id), sessionId)
      }
    } catch (error) { throw new RuntimePersistenceError('角色检查点恢复检查失败', error) }
  }

  save(sessionId: string, actorId: string | number, turnId: string, snapshot: RuntimeCheckpoint): void {
    this.sessions.read(sessionId)
    const id = String(actorIdSchema.parse(actorId))
    const parsed = runtimeCheckpointSchema.parse(snapshot)
    if (parsed.sessionId !== sessionId) throw new Error('Actor checkpoint session mismatch')
    const checkpoint = this.sessions.storedCheckpoint(this.sessions.modelCheckpoint(parsed, id))
    const event = this.sessions.database.transaction(() => {
      this.sessions.checkpointStorage.write(checkpoint, id)
      return this.sessions.events.insert(sessionId, turnId, 'actor.checkpoint', { actorId, entries: checkpoint.entries.length })
    })
    this.sessions.events.publish(event)
  }
}
