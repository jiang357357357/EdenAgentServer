import { parseStoredIdentity } from '@eden/store'
import { createHash } from 'node:crypto'
import { runtimeCheckpointSchema } from '@eden/api'
import type { RuntimeCheckpoint } from '@eden/api'
import type { EdenDatabase } from '@eden/store'

const entryStorageFormat = 'eden.checkpoint.entries.v1'
const validCount = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const digest = (json: string) => createHash('sha256').update(json).digest('hex')

/** Inline checkpoints remain readable and are split on their next successful write. */
export class CheckpointStorage {
  constructor(private readonly database: EdenDatabase) {}

  decode(sessionId: string, serialized: string, actorId?: string): RuntimeCheckpoint {
    const raw = parseStoredIdentity(serialized) as Record<string, unknown>
    if (raw?.entryStorage === undefined) {
      const checkpoint = runtimeCheckpointSchema.parse(raw)
      if (checkpoint.sessionId !== sessionId) throw new Error('Stored checkpoint session mismatch')
      return checkpoint
    }
    const { entryStorage, entryCount, ...header } = raw
    if (entryStorage !== entryStorageFormat || !validCount(entryCount)
      || header.sessionId !== sessionId || !Array.isArray(header.entries) || header.entries.length !== 0)
      throw new Error('Invalid checkpoint entry storage header')
    const rows = this.database.connection.prepare(`SELECT position, entry_hash, entry_json FROM checkpoint_entries
      WHERE session_id=? AND actor_id=? ORDER BY position`)
    for (const row of rows.iterate(sessionId, actorId ?? '')) {
      if (row.position !== header.entries.length || typeof row.entry_json !== 'string' || row.entry_hash !== digest(row.entry_json))
        throw new Error('Missing or corrupt checkpoint entry')
      header.entries.push(parseStoredIdentity(row.entry_json))
    }
    if (header.entries.length !== entryCount) throw new Error('Checkpoint entry count mismatch')
    return runtimeCheckpointSchema.parse(header)
  }

  write(checkpoint: RuntimeCheckpoint, actorId?: string, updatedAt = Date.now()): void {
    if (!this.database.inTransaction) throw new Error('Checkpoint write requires a database transaction')
    const { sessionId, entries } = checkpoint
    const db = this.database.connection
    const owner = actorId ?? ''
    const previous = db.prepare('SELECT position, entry_hash FROM checkpoint_entries WHERE session_id=? AND actor_id=?').all(sessionId, owner)
    const hashes = new Map(previous.map(row => [row.position, row.entry_hash]))
    const upsert = db.prepare(`INSERT INTO checkpoint_entries VALUES(?,?,?,?,?)
      ON CONFLICT(session_id,actor_id,position) DO UPDATE SET entry_hash=excluded.entry_hash,entry_json=excluded.entry_json`)
    for (const [position, entry] of entries.entries()) {
      const json = JSON.stringify(entry), hash = digest(json)
      if (hashes.get(position) !== hash) upsert.run(sessionId, owner, position, hash, json)
    }
    db.prepare('DELETE FROM checkpoint_entries WHERE session_id=? AND actor_id=? AND position>=?').run(sessionId, owner, entries.length)
    const header = JSON.stringify({ ...checkpoint, entries: [], entryStorage: entryStorageFormat, entryCount: entries.length })
    if (actorId === undefined)
      db.prepare(`INSERT INTO runtime_checkpoints VALUES(?,?,?) ON CONFLICT(session_id) DO UPDATE
        SET checkpoint_json=excluded.checkpoint_json, updated_at=excluded.updated_at`).run(sessionId, header, updatedAt)
    else
      db.prepare(`INSERT INTO actor_checkpoints VALUES(?,?,?,?) ON CONFLICT(session_id,actor_id) DO UPDATE
        SET checkpoint_json=excluded.checkpoint_json, updated_at=excluded.updated_at`).run(sessionId, actorId, header, updatedAt)
  }
}
