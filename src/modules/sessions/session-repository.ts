import { assignActorKeys } from './actor-keys.ts'
import { parseStoredIdentity } from '@eden/store'
import { accountFilter, currentAccount, SessionOwnership } from '../accounts/index.ts'
import { randomUUID } from 'node:crypto'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import type { EdenDatabase } from '@eden/store'
import { modelContextUsage, runtimeCheckpointSchema, runtimeOriginSchema, sessionPurposeSchema, sessionSourceChannelSchema, toJson } from '@eden/api'
import type { JsonValue, RuntimeCheckpoint, RuntimeOrigin, SessionPurpose, SessionSourceChannel } from '@eden/api'
import type { SessionSummary } from './contracts.ts'
import { SessionEvents } from './session-events.ts'
import { latestMetadataEvent } from './session-metadata-query.ts'
import { readReplyTimer } from './reply-timer-query.ts'
import { sessionStorage } from './session-storage.ts'
import { privateToolCheckpoint, privateToolHistoryEntries, modelHistoryReceipts, privateMemoryCheckpoint, recoverCheckpointMedia, checkpointImageReceipts } from '../tool-results/index.ts'
import { historyEventReceipt } from '../tool-results/index.ts'
import { MemoryRepository } from '../memories/index.ts'
import { SessionContextDeletion } from './history/context-deletion.ts'
import { assertCheckpointImages } from '@eden/runtime-pi'
import { CheckpointStorage } from './checkpoint-storage.ts'
import { recoverActorConfidence } from './history/actor-confidence-recovery.ts'
import { ProjectRepository } from '../projects/index.ts'

interface SessionMetadata {
  groupAvatar?: string
  participants: JsonValue[]
  environment: JsonValue
  metadataSeq: string
  metadataUpdatedAt: number
}

export class SessionRepository {
  private attachmentCheckpoint?: import('../attachments/index.ts').AttachmentCheckpoint
  useAttachmentStorage(storage: import('../attachments/index.ts').AttachmentCheckpoint): void { this.attachmentCheckpoint = storage }
  storedCheckpoint(snapshot: RuntimeCheckpoint): RuntimeCheckpoint { return this.attachmentCheckpoint?.store(snapshot) ?? snapshot }
  persistContextDeletion(sessionId: string): void { new SessionContextDeletion(this.database, this.attachmentCheckpoint, this.checkpointStorage).persist(sessionId) }
  isRunningJobTurn(sessionId: string, turnId: string, kinds: readonly string[]): boolean {
    this.ownership.assert(sessionId)
    const row = this.database.connection.prepare(`SELECT j.kind FROM inputs i JOIN jobs j ON j.input_id=i.id
      WHERE i.session_id=? AND i.turn_id=? AND i.state='running' AND j.state='dispatched'`).get(sessionId, turnId)
    return Boolean(row && kinds.includes(String(row.kind)))
  }
  readonly events: SessionEvents
  readonly ownership: SessionOwnership
  readonly checkpointStorage: CheckpointStorage
  constructor(readonly database: EdenDatabase, readonly origin: RuntimeOrigin) {
    this.events = new SessionEvents(database)
    this.ownership = new SessionOwnership(database)
    this.checkpointStorage = new CheckpointStorage(database)
  }

  create(title: string, participants: JsonValue[] = [], environment: JsonValue = null,
    classification: { purpose: SessionPurpose; sourceChannel: SessionSourceChannel } = { purpose: 'user_chat', sourceChannel: 'app' },
    id: string = randomUUID(), projectId?: string, groupAvatar?: string): SessionSummary {
    if (groupAvatar && participants.length < 2) throw new Error("Group avatar requires at least two participants")
    const external = ['qq', 'douyin', 'esp32', 'core_call'].includes(classification.sourceChannel)
    if (external && this.origin !== 'mon') throw new Error('External channel sessions belong to Mon')
    if (external && (classification.purpose !== 'user_chat' || participants.length !== 1))
      throw new Error('External channel sessions require one acting participant')
    const now = Date.now()
    const event = this.database.transaction(() => {
      this.database.connection.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?)').run(id, title, this.origin, 'active', now, now)
      this.database.connection.prepare('UPDATE session_classification SET purpose=?,source_channel=? WHERE session_id=?')
        .run(classification.purpose, classification.sourceChannel, id)
      const account = currentAccount()
      const key = account?.key ?? this.database.connection.prepare("SELECT value FROM realm_meta WHERE key='account_key'").get()?.value
      if (typeof key === 'string') this.ownership.assign(id, key)
      if (projectId) new ProjectRepository(this.database).setSessionProject(id, projectId)
      return this.events.insert(id, null, 'session.created', {
        ...(groupAvatar ? { groupAvatar } : {}), participants, environment, title, titleSource: title.trim() ? 'user' : null,
        purpose: classification.purpose, sourceChannel: classification.sourceChannel,
        ...(projectId ? { projectId } : {}),
      })
    })
    this.events.publish(event)
    return this.read(id)
  }

  private summaryQuery?: import('node:sqlite').StatementSync
  private prepareSummary() {
    // Each branch uses the (session_id,kind,seq) index. Fetch only the winning event's payload.
    const head = (kind:string) => `COALESCE((SELECT seq FROM events WHERE session_id=s.id AND kind='${kind}' ORDER BY seq DESC LIMIT 1),-1)`
    return this.database.connection.prepare(`SELECT s.*,c.purpose,c.source_channel,sp.project_id,(a.session_id IS NOT NULL) AS archived,
      m.payload_json AS metadata_json,t.payload_json AS title_json,t.kind AS title_kind,u.payload_json AS usage_json,
      EXISTS(SELECT 1 FROM inputs WHERE session_id=s.id AND state IN ('queued','running')) AS busy,
      COALESCE(p.pinned,0) AS pinned,COALESCE(p.updated_at,0) AS pin_updated_at,
      COALESCE(CAST(w.revision AS TEXT),'0') AS project_revision FROM sessions s
      JOIN session_classification c ON c.session_id=s.id LEFT JOIN session_archives a ON a.session_id=s.id
      LEFT JOIN session_pins p ON p.session_id=s.id
      LEFT JOIN session_projects sp ON sp.session_id=s.id
      LEFT JOIN session_workspaces w ON w.session_id=s.id
      LEFT JOIN events m ON m.session_id=s.id AND m.seq=max(${head('session.created')},${head('session.metadata.updated')})
      LEFT JOIN events t ON t.session_id=s.id AND t.seq=max(${head('session.title_updated')},${head('session.renamed')})
      LEFT JOIN session_model_usage_heads h ON h.session_id=s.id
      LEFT JOIN events u ON u.session_id=s.id AND u.seq=h.seq
      WHERE s.id=? AND s.origin=? AND s.status!='deleted'`)
  }

  read(id: string): SessionSummary {
    this.ownership.assert(id)
    const row = (this.summaryQuery ??= this.prepareSummary()).get(id, this.origin)
    if (!row) throw new Error('Session not found')
    const metadata = parseStoredIdentity(String(row.metadata_json ?? '{}')) as Record<string,JsonValue>
    const latestUsage = row.usage_json ? parseStoredIdentity(String(row.usage_json)) : undefined
    const usage = latestUsage ? modelContextUsage(latestUsage) : undefined
    const titleSource = row.title_kind === 'session.renamed' ? 'user' : JSON.parse(String(row.title_json ?? '{}')).titleSource
    return {
      ...usage,
      ...(typeof row.project_id === 'string' ? { projectId: row.project_id } : {}),
      projectRevision: String(row.project_revision),
      id: String(row.id), title: String(row.title), titleSource: typeof titleSource === 'string' ? titleSource : String(row.title).trim() ? 'user' : 'pending',
      status: row.status === 'closed' ? 'closed' : 'active', executionStatus: row.busy ? 'busy' : 'idle',
      runtimeOrigin: runtimeOriginSchema.parse(row.origin),
      archived: row.archived === 1,
      pinned: row.pinned === 1, pinUpdatedAt: Number(row.pin_updated_at),
      purpose: sessionPurposeSchema.parse(row.purpose), sourceChannel: sessionSourceChannelSchema.parse(row.source_channel),
      ...(typeof metadata.groupAvatar === 'string' && metadata.groupAvatar ? { groupAvatar: metadata.groupAvatar } : {}),
      participants: Array.isArray(metadata.participants) ? metadata.participants : [], environment: metadata.environment ?? null,
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at),
    }
  }

  /** Synchronization needs the current roster/environment, not usage, titles or input queue state. */
  readMetadata(id: string): SessionMetadata {
    this.ownership.assert(id)
    const row = this.database.connection.prepare("SELECT created_at FROM sessions WHERE id=? AND origin=? AND status!='deleted'").get(id, this.origin)
    if (!row) throw new Error('Session not found')
    return this.metadata(id, Number(row.created_at))
  }

  replyTimer(id: string) {
    this.readMetadata(id)
    return readReplyTimer(this.database, id)
  }

  private metadata(id: string, createdAt: number): SessionMetadata {
    const latest = latestMetadataEvent(this.database, id, ['session.created', 'session.metadata.updated'])
    const payload: Record<string, unknown> = parseStoredIdentity(latest?.payloadJson ?? '{}') as Record<string, unknown>
    return {
      ...(typeof payload.groupAvatar === 'string' ? { groupAvatar: payload.groupAvatar } : {}),
      participants: Array.isArray(payload.participants) ? payload.participants.map(toJson) : [],
      environment: toJson(payload.environment ?? null),
      metadataSeq: String(latest?.seq ?? 0n), metadataUpdatedAt: latest?.createdAt ?? createdAt,
    }
  }

  list(limit = 100, includeClosed = false, includeBackground = true, purpose?: SessionPurpose, sourceChannel?: SessionSourceChannel, archived?: boolean): SessionSummary[] {
    return this.listIds(limit, includeClosed, includeBackground, purpose, sourceChannel, archived).map(id => this.read(id))
  }

  /** Snapshot ordered IDs, then recheck each summary's ownership while allowing other connections to run. */
  async listAsync(limit = 100, includeClosed = false, includeBackground = true, purpose?: SessionPurpose,
    sourceChannel?: SessionSourceChannel, signal?: AbortSignal, archived?: boolean, offset = 0): Promise<SessionSummary[]> {
    await yieldToEventLoop(undefined, { signal })
    const ids = this.listIds(limit, includeClosed, includeBackground, purpose, sourceChannel, archived, offset)
    const sessions: SessionSummary[] = []
    let count = 0, started = performance.now()
    for (const id of ids) {
      if (count >= 25 || performance.now() - started >= 8) {
        await yieldToEventLoop(undefined, { signal })
        count = 0; started = performance.now()
      }
      signal?.throwIfAborted()
      // A deleted session or revoked owner rejects the entire read, never a partial authorized snapshot.
      sessions.push(this.read(id))
      count++
    }
    signal?.throwIfAborted()
    return sessions
  }

  private listIds(limit: number, includeClosed: boolean, includeBackground: boolean,
    purpose?: SessionPurpose, sourceChannel?: SessionSourceChannel, archived?: boolean, offset = 0): string[] {
    const defaultApp = !includeBackground && !purpose && !sourceChannel
    return this.database.connection.prepare(`SELECT s.id FROM sessions s JOIN session_classification c ON c.session_id=s.id
      LEFT JOIN session_archives a ON a.session_id=s.id
      LEFT JOIN session_pins p ON p.session_id=s.id
      WHERE ${accountFilter(this.database, 's.id')} AND s.origin=? AND s.status!='deleted' AND (? OR s.status='active')
      AND (? IS NULL OR c.purpose=?) AND (? IS NULL OR c.source_channel=?)
      AND (?=0 OR (c.purpose='user_chat' AND c.source_channel='app'))
      AND (? IS NULL OR (a.session_id IS NOT NULL)=?)
      ORDER BY COALESCE(p.pinned,0) DESC,CASE WHEN p.pinned=1 THEN p.updated_at ELSE 0 END DESC,s.updated_at DESC,s.id LIMIT ? OFFSET ?`)
      .all(this.origin, Number(includeClosed), purpose ?? null, purpose ?? null, sourceChannel ?? null, sourceChannel ?? null,
        Number(defaultApp), archived === undefined ? null : Number(archived), archived === undefined ? null : Number(archived),
        Math.min(limit, 1000), offset).map(row => String(row.id))
  }

  rename(id: string, title: string): SessionSummary {
    this.readMetadata(id)
    this.updateTitle(id, title, 'user')
    return this.read(id)
  }

  setArchived(id: string, archived: boolean): SessionSummary {
    const current = this.read(id)
    if (current.archived === archived) return current
    const event = this.database.transaction(() => {
      const now = Date.now()
      if (archived) this.database.connection.prepare('INSERT INTO session_archives VALUES(?,?)').run(id, now)
      else this.database.connection.prepare('DELETE FROM session_archives WHERE session_id=?').run(id)
      this.database.connection.prepare('UPDATE sessions SET updated_at=? WHERE id=?').run(now, id)
      return this.events.insert(id, null, 'session.archive_updated', { archived })
    })
    this.events.publish(event)
    return this.read(id)
  }

  setPinned(id: string, pinned: boolean): SessionSummary {
    this.readMetadata(id)
    const event = this.database.transaction(() => {
      const current = this.database.connection.prepare('SELECT pinned,updated_at FROM session_pins WHERE session_id=?').get(id)
      if (Boolean(current?.pinned) === pinned) return undefined
      const pinUpdatedAt = Math.max(Date.now(), Number(current?.updated_at ?? 0) + 1)
      this.database.connection.prepare(`INSERT INTO session_pins(session_id,pinned,updated_at) VALUES(?,?,?)
        ON CONFLICT(session_id) DO UPDATE SET pinned=excluded.pinned,updated_at=excluded.updated_at`)
        .run(id, Number(pinned), pinUpdatedAt)
      return this.events.insert(id, null, 'session.pin_updated', { pinned, pinUpdatedAt })
    })
    if (event) this.events.publish(event)
    return this.read(id)
  }

  /** Installs the deterministic first-message title only while the session is still unnamed. */
  setFallbackTitle(id: string, title: string, turnId: string): boolean {
    this.read(id)
    if (this.titleSource(id) !== undefined) return false
    return this.updateTitle(id, title, 'fallback', turnId, new Set([undefined]))
  }

  /** Replaces an automatic fallback, but never a user-selected or newer generated title. */
  setGeneratedTitle(id: string, title: string, turnId: string): boolean {
    this.read(id)
    return this.updateTitle(id, title, 'generated', turnId, new Set(['fallback']))
  }

  private updateTitle(id: string, title: string, source: 'fallback' | 'generated' | 'user', turnId: string | null = null,
    expected?: ReadonlySet<string | undefined>): boolean {
    let event: ReturnType<SessionEvents['insert']> | undefined
    const changed = this.database.transaction(() => {
      if (expected && !expected.has(this.titleSource(id))) return false
      const now = Date.now()
      this.database.connection.prepare('UPDATE sessions SET title=?, updated_at=? WHERE id=?').run(title, now, id)
      event = this.events.insert(id, turnId, 'session.title_updated', { title, titleSource: source })
      return true
    })
    if (event) this.events.publish(event)
    return changed
  }

  private titleSource(id: string, storedTitle = ''): string | undefined {
    const latest = latestMetadataEvent(this.database, id, ['session.title_updated', 'session.renamed'])
    if (latest) {
      if (latest.kind === 'session.renamed') return 'user'
      const payload = JSON.parse(latest.payloadJson) as { titleSource?: unknown }
      if (typeof payload.titleSource === 'string') return payload.titleSource
    }
    if (!storedTitle) {
      const row = this.database.connection.prepare('SELECT title FROM sessions WHERE id=?').get(id)
      storedTitle = String(row?.title ?? '')
    }
    return storedTitle.trim() ? 'user' : undefined
  }

  rosterForChange(sessionId: string, participants: JsonValue[]): JsonValue[] {
    this.readMetadata(sessionId)
    return assignActorKeys(this.database, sessionId, participants)
  }

  setMetadata(id: string, participants?: JsonValue[], environment?: JsonValue,
    profile?: { title?: string | undefined; groupAvatar?: string | null | undefined }): SessionSummary {
    const current = this.read(id)
    const members = participants ?? current.participants
    const avatar = members.length < 2 ? null : profile?.groupAvatar === undefined ? current.groupAvatar : profile.groupAvatar
    const events = this.database.transaction(() => {
      const title = profile?.title ?? current.title
      this.database.connection.prepare('UPDATE sessions SET title=?, updated_at=? WHERE id=?').run(title, Date.now(), id)
      const updates = [this.events.insert(id, null, 'session.metadata.updated', {
        participants: members, environment: environment ?? current.environment,
        ...(avatar || current.groupAvatar ? { groupAvatar: avatar ?? null } : {}),
      })]
      if (title !== current.title) updates.push(this.events.insert(id, null, 'session.title_updated', { title, titleSource: 'user' }))
      return updates
    })
    for (const event of events) this.events.publish(event)
    return this.read(id)
  }

  setStatus(id: string, state: 'closed' | 'deleted'): void {
    this.read(id)
    const event = this.database.transaction(() => {
      this.database.connection.prepare('UPDATE sessions SET status=?, updated_at=? WHERE id=?').run(state, Date.now(), id)
      this.database.connection.prepare("UPDATE inputs SET state='cancelled' WHERE session_id=? AND state IN ('queued','held')").run(id)
      if (state === 'deleted') this.database.connection.prepare('DELETE FROM runtime_settings WHERE key GLOB ?').run(`effort:${id}:*`)
      if (state === 'deleted') this.database.connection.prepare('DELETE FROM runtime_settings WHERE key=?').run(`command.terminal.session.${id}`)
      if (state === 'deleted') this.database.connection.prepare('DELETE FROM runtime_settings WHERE key=?').run(`channel.peer.${id}`)
      return this.events.insert(id, null, `session.${state}`, {})
    })
    this.events.publish(event)
  }

  checkpoint(sessionId: string): RuntimeCheckpoint | undefined {
    this.assertContextReady(sessionId)
    return sessionStorage('会话检查点读取失败', () => {
      const row = this.database.connection.prepare('SELECT checkpoint_json FROM runtime_checkpoints WHERE session_id=?').get(sessionId)
      const checkpoint = row ? this.checkpointStorage.decode(sessionId, String(row.checkpoint_json)) : undefined
      return checkpoint ? this.restoreModelCheckpoint(checkpoint) : undefined
    })
  }

  assertContextReady(sessionId: string): void {
    this.read(sessionId)
  }

  modelCheckpoint(snapshot: RuntimeCheckpoint, actorId?: string): RuntimeCheckpoint {
    this.assertContextReady(snapshot.sessionId)
    const checkpoint = privateToolCheckpoint(privateMemoryCheckpoint(new SessionContextDeletion(this.database).project(runtimeCheckpointSchema.parse(snapshot), actorId),
      new MemoryRepository(this.database).credentialValues()))
    assertCheckpointImages(checkpoint)
    return checkpoint
  }

  restoreModelCheckpoint(snapshot: RuntimeCheckpoint, actorId?: string): RuntimeCheckpoint {
    this.assertContextReady(snapshot.sessionId)
    snapshot = this.attachmentCheckpoint?.restore(snapshot) ?? snapshot
    snapshot = recoverActorConfidence(this.database, snapshot, actorId)
    const receipts = modelHistoryReceipts(this.database, snapshot.sessionId)
    const images = checkpointImageReceipts(this.database, snapshot, receipts)
    const recovered = privateToolCheckpoint(recoverCheckpointMedia(snapshot, images), receipts, true,
      historyEventReceipt(this.database, snapshot.sessionId))
    return this.modelCheckpoint(recovered, actorId)
  }

  modelHistory(payloads: JsonValue[], sessionId: string): JsonValue[] {
    this.assertContextReady(sessionId)
    return privateToolHistoryEntries(payloads, modelHistoryReceipts(this.database, sessionId))
  }

  saveCheckpoint(snapshot: RuntimeCheckpoint, turnId: string): RuntimeCheckpoint {
    const projected = this.modelCheckpoint(snapshot)
    const checkpoint = this.storedCheckpoint(projected)
    const event = sessionStorage('会话检查点提交失败', () => this.database.transaction(() => {
      this.checkpointStorage.write(checkpoint)
      return this.events.insert(checkpoint.sessionId, turnId, 'runtime.checkpoint', { entries: checkpoint.entries.length })
    }))
    this.events.publish(event)
    return projected
  }
}
