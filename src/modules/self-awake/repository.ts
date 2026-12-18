import { parseStoredIdentity } from '@eden/store'
import { accountFilter, currentAccount, SessionOwnership } from '../accounts/index.ts'
import { wakeDeadline } from './deadline.ts'
import { SelfAwakeTimerPublication } from './timer-publication.ts'
import { readExternalSchedule } from './external-schedule.ts'
import { readNotificationHistory } from './notification-history.ts'
import { previewNotificationReview, resolveNotificationReview } from './notification-review.ts'
import { previewRunReview, resolveRunReview } from './run-review.ts'
import { JobRepository } from '../jobs/index.ts'
import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import type { EdenDatabase } from '@eden/store'
import { restoreEventContent } from '@eden/store'
import { selfAwakeListSchema, selfAwakeExecutionSchema, selfAwakeDiaryWriteSchema, toJson } from '@eden/api'
import type { JobInfo, JsonValue } from '@eden/api'
import { SelfAwakeRoleRepository } from './role-repository.ts'
import { SelfAwakeControlRepository } from './control-repository.ts'
import { executionSchedule } from './execution-schedule.ts'

export class SelfAwakeRepository {
  readonly timerPublication: SelfAwakeTimerPublication
  readonly roles: SelfAwakeRoleRepository
  readonly control: SelfAwakeControlRepository
  constructor(readonly database: EdenDatabase, private readonly scheduleStateFile?: string, private readonly externalScheduler = Boolean(scheduleStateFile),
    private readonly dutyRole?: () => string | null) {
    this.timerPublication = new SelfAwakeTimerPublication(database, scheduleStateFile, externalScheduler, dutyRole)
    this.roles = new SelfAwakeRoleRepository(database)
    this.control = new SelfAwakeControlRepository(database)
  }
  controlState() {
    return { ...this.control.read(), publicationError: this.timerPublication.fault ?? null, scheduler: this.timerPublication.status(), schedule: this.wakeSchedule() }
  }
  updateControl(enabled: boolean, expectedUpdatedAt: number) {
    this.control.update(enabled, expectedUpdatedAt)
    try { this.timerPublication.publish() }
    catch { /* The saved switch already gates Agent execution; delivery errors remain visible and retry via the outbox. */ }
    return this.controlState()
  }
  deadline(now = Date.now(), sessionId?: string) { return wakeDeadline(this.database, this.scheduleStateFile, now, sessionId ? this.roles.target(sessionId) : undefined) }
  runReview(runId: string) { this.read(runId); return previewRunReview(this.database, runId) }
  resolveRun(runId: string, fingerprint: string, decision: 'completed' | 'failed', note: string) {
    this.read(runId)
    return resolveRunReview(this.database, runId, fingerprint, decision, note)
  }
  notificationReview(runId: string) { this.read(runId); return previewNotificationReview(this.database, runId) }
  resolveNotification(runId: string, fingerprint: string, decision: 'delivered' | 'suppressed', note: string) {
    this.read(runId)
    return resolveNotificationReview(this.database, runId, fingerprint, decision, note)
  }

  begin(job: JobInfo, request: JsonValue, author: JsonValue): string {
    const old = this.database.connection.prepare('SELECT id FROM self_awake_runs WHERE job_id=?').get(job.id)
    if (old) {
      this.database.connection.prepare("UPDATE self_awake_runs SET request_json=?,author_json=?,attempts=?,updated_at=? WHERE id=? AND state='preparing'")
        .run(JSON.stringify(request), JSON.stringify(author), job.attempts, Date.now(), old.id!)
      return String(old.id)
    }
    if (!job.sessionId) throw new Error('Self-awake requires a target session')
    const id = randomUUID(), now = Date.now()
    this.database.connection.prepare(`INSERT INTO self_awake_runs(id,job_id,session_id,event_id,state,request_json,author_json,attempts,created_at,updated_at)
      VALUES(?,?,?,?,'preparing',?,?,?,?,?)`).run(id, job.id, job.sessionId,
        request && typeof request === 'object' && !Array.isArray(request) ? String(request.event_id ?? '') : '', JSON.stringify(request), JSON.stringify(author), job.attempts, now, now)
    return id
  }

  dispatchedInTransaction(id: string, inputId: string, turnId: string): void {
    if (!this.database.inTransaction) throw new Error('Self-awake dispatch requires an owning transaction')
    this.database.connection.prepare("UPDATE self_awake_runs SET state='running',input_id=?,turn_id=?,started_at=?,updated_at=?,last_error=NULL WHERE id=?")
      .run(inputId, turnId, Date.now(), Date.now(), id)
  }

  fail(id: string, error: string): void {
    this.database.transaction(() => {
      const row = this.database.connection.prepare('SELECT session_id FROM self_awake_runs WHERE id=?').get(id)
      if (!row) throw new Error('Self-awake run not found in this world')
      new SessionOwnership(this.database).assert(String(row.session_id))
      const now = Date.now()
      this.database.connection.prepare("UPDATE self_awake_runs SET state='failed',last_error=?,completed_at=?,updated_at=? WHERE id=?")
        .run(error.slice(0, 4000), now, now, id)
    })
  }

  writeDiary(sessionId: string, turnId: string, raw: unknown) {
    const input = selfAwakeDiaryWriteSchema.parse(raw)
    return this.database.transaction(() => {
      const row = this.database.connection.prepare('SELECT id FROM self_awake_runs WHERE session_id=? AND turn_id=?').get(sessionId, turnId)
      if (!row) throw new Error('写日记需要当前自醒回合')
      const run = this.read(String(row.id))
      if (run.status !== 'running') throw new Error('当前自醒已经结束')
      const author = object(run.authorSnapshot), id = run.diaries[0]?.id ?? randomUUID(), now = Date.now()
      this.database.connection.prepare(`INSERT INTO self_awake_diaries(id,run_id,session_id,actor_id,character_id,title,content,mood,metadata_json,created_at)
        VALUES(?,?,?,?,?,?,?,'','{}',?) ON CONFLICT(run_id) DO UPDATE SET title=excluded.title,content=excluded.content`)
        .run(id, run.id, sessionId, String(author.actorId ?? ''), String(author.characterId ?? ''), input.title, input.content, now)
      this.database.connection.prepare('UPDATE self_awake_runs SET diary_cleared=0,updated_at=? WHERE id=?').run(now, run.id)
      return { status: 'saved', diaryId: id, title: input.title, savedAt: now }
    })
  }

  finish(id: string, text: string): void {
    this.database.transaction(() => {
      const run = this.read(id)
      if (run.status !== 'running') return
      if (!run.diaries.length && !text.trim()) throw new Error('自醒日记正文不能为空')
      const now = Date.now()
      const author = object(run.authorSnapshot)
      if (!run.diaries.length) this.database.connection.prepare(`INSERT INTO self_awake_diaries(id,run_id,session_id,actor_id,character_id,title,content,mood,metadata_json,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?)`).run(randomUUID(), id, run.sessionId, String(author.actorId ?? ''), String(author.characterId ?? ''),
          '自醒日记', text, '', '{}', now)
      this.database.connection.prepare("UPDATE self_awake_runs SET state='completed',decision_json=NULL,completed_at=?,updated_at=? WHERE id=?")
        .run(now, now, id)
    })
  }

  finishConnectorEvent(id: string): void {
    this.database.transaction(() => {
      const run = this.read(id)
      if (run.status !== 'running') return
      const row = this.database.connection.prepare('SELECT kind FROM jobs WHERE id=?').get(run.jobId)
      if (row?.kind !== 'connector.event') throw new Error('Not a connector event run')
      const now = Date.now()
      this.database.connection.prepare("UPDATE self_awake_runs SET state='completed',decision_json=NULL,completed_at=?,updated_at=? WHERE id=? AND state='running'").run(now, now, id)
    })
  }

  read(id: string) {
    selfAwakeExecutionSchema.parse({ runId: id })
    const row = this.database.connection.prepare('SELECT * FROM self_awake_runs WHERE id=?').get(id)
    if (!row) throw new Error('Self-awake run not found in this world')
    new SessionOwnership(this.database).assert(String(row.session_id))
    return this.fromRow(row)
  }

  clearHistory() {
    return this.database.transaction(() => {
      const scope = accountFilter(this.database, 'session_id')
      const active = this.database.connection.prepare(`SELECT 1 FROM self_awake_runs WHERE ${scope}
        AND state NOT IN ('completed','failed','action_failed') LIMIT 1`).get()
      if (active) throw new Error('仍有自醒正在处理，请结束后再清空历史。')
      const ids = `SELECT id FROM self_awake_runs WHERE ${scope}`
      for (const table of ['self_awake_notification_reviews', 'self_awake_run_reviews', 'self_awake_notification_history', 'self_awake_diaries']) {
        this.database.connection.prepare(`DELETE FROM ${table} WHERE run_id IN (${ids})`).run()
      }
      const result = this.database.connection.prepare(`DELETE FROM self_awake_runs WHERE ${scope}`).run()
      return { deleted: Number(result.changes), clearedAt: Date.now() }
    })
  }

  clearDiaries() {
    return this.database.transaction(() => {
      this.database.connection.prepare(`UPDATE self_awake_runs SET diary_cleared=1 WHERE ${accountFilter(this.database, 'session_id')} AND EXISTS(SELECT 1 FROM self_awake_diaries d WHERE d.run_id=self_awake_runs.id)`).run()
      const result = this.database.connection.prepare(`DELETE FROM self_awake_diaries WHERE ${accountFilter(this.database, 'session_id')}`).run()
      return { deleted: Number(result.changes), clearedAt: Date.now() }
    })
  }

  list(params: unknown) {
    const input = selfAwakeListSchema.parse(params), query = input.query?.trim() ?? ''
    const diaryMatch = "EXISTS(SELECT 1 FROM self_awake_diaries d WHERE d.run_id=self_awake_runs.id AND (?='' OR instr(lower(d.title),lower(?))>0 OR instr(lower(d.content),lower(?))>0))"
    const where = input.diariesOnly ? diaryMatch : `(?='' OR instr(lower(request_json),lower(?))>0 OR instr(lower(COALESCE(decision_json,'')),lower(?))>0 OR ${diaryMatch})`
    const values = input.diariesOnly ? [query, query, query] : [query, query, query, query, query, query]
    const scopedWhere = `${accountFilter(this.database, 'session_id')} AND ${where}`
    const count = Number(this.database.connection.prepare(`SELECT COUNT(*) AS count FROM self_awake_runs WHERE ${scopedWhere}`).get(...values)?.count ?? 0)
    const rows = this.database.connection.prepare(`SELECT * FROM self_awake_runs WHERE ${scopedWhere} ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?`)
      .all(...values, input.pageSize, (input.page - 1) * input.pageSize)
    const schedule = this.wakeSchedule()
    return { schedule, count, page: input.page, pageSize: input.pageSize, totalPages: Math.ceil(count / input.pageSize), results: rows.map(row => this.fromRow(row)) }
  }

  wakeSchedule(sessionId?: string) {
    sessionId = this.scheduleTarget(sessionId)
    if (!this.control.read().enabled) return { status: 'disabled' as const, nextWakeAt: null, reason: '当前世界的自醒已关闭，待执行计划保留；已提交的回合继续完成' }
    if (this.dutyRole && !sessionId) return { status: 'unscheduled' as const, nextWakeAt: null, reason: '当前值日生的自醒计划尚未就绪' }
    if (this.isInactiveDutySession(sessionId))
      return { status: 'disabled' as const, nextWakeAt: null, reason: '角色已交班，原自醒计划保留' }
    const next = this.database.connection.prepare(`SELECT due_at,payload_json FROM jobs WHERE ${accountFilter(this.database, "session_id")} AND (? IS NULL OR session_id=?) AND kind='self_awake' AND state='queued' ORDER BY due_at LIMIT 1`).get(sessionId ?? null, sessionId ?? null)
    const external = this.externalScheduler ? this.externalSchedule(sessionId) : null
    const local = next ? { status: 'scheduled', source: 'tool', nextWakeAt: new Date(Number(next.due_at)).toISOString(), reason: String(object(JSON.parse(String(next.payload_json))).prompt ?? '') } : null
    const ownsSchedule = this.ownsSchedule(sessionId)
    const plan = this.externalScheduler ? (ownsSchedule || external?.status === 'unavailable' ? external : null) : local
    return executionSchedule(this.database, sessionId, plan)
  }

  private isInactiveDutySession(sessionId?: string): boolean {
    return Boolean(this.dutyRole && sessionId && this.roles.schedulerKind(sessionId) === 'role'
      && this.roles.payload(sessionId).roleScope !== this.dutyRole())
  }

  private ownsSchedule(sessionId?: string): boolean {
    return Boolean(sessionId) || !currentAccount() || Boolean(this.database.connection.prepare(
      `SELECT 1 FROM self_awake_submissions s JOIN jobs j ON j.id=s.job_id WHERE ${accountFilter(this.database, 'j.session_id')} LIMIT 1`).get())
  }

  private scheduleTarget(sessionId?: string): string | undefined {
    if (sessionId) return this.roles.target(sessionId)
    const role = this.database.connection.prepare(`SELECT r.session_id FROM self_awake_role_scopes r JOIN sessions s ON s.id=r.session_id
      LEFT JOIN jobs j ON j.session_id=r.session_id AND j.kind='self_awake' AND j.state='queued'
      WHERE s.status='active' AND ${accountFilter(this.database, 'r.session_id')} AND (?=0 OR r.scope_key=?)
      ORDER BY j.due_at IS NULL,j.due_at,r.scope_key LIMIT 1`).get(Number(Boolean(this.dutyRole)), this.dutyRole?.() ?? null)
    return role ? this.roles.target(String(role.session_id)) : undefined
  }

  private externalSchedule(sessionId?: string) {
    try {
      this.timerPublication.assertAvailable()
      const revision = sessionId ? Number(this.database.connection.prepare('SELECT revision FROM self_awake_session_schedules WHERE session_id=?').get(sessionId)?.revision ?? 0) : 0
      return readExternalSchedule(this.scheduleStateFile, sessionId, revision)
    } catch (error) {
      return { status: 'unavailable' as const, nextWakeAt: null,
        reason: error instanceof Error ? error.message : '无法读取当前安装的自醒调度状态' }
    }
  }

  inputFailure(sessionId: string, inputId: string, state: string): string {
    const event = this.database.connection.prepare(`SELECT payload_json FROM events WHERE session_id=?
      AND kind IN ('input.interrupted','input.failed','input.cancelled') AND json_extract(payload_json,'$.inputId')=?
      ORDER BY seq DESC LIMIT 1`).get(sessionId, inputId)
    const payload = event ? object(parseStoredIdentity(String(event.payload_json))) : {}
    const rawReason = payload.reason ?? payload.error
    const reason = rawReason === 'Server restarted during execution' ? '服务在执行期间重启，原任务已中断' : rawReason
    return `自醒输入未完成（${state}）${reason ? `：${String(reason)}` : ''}`
  }

  pendingResults(): { id: string; inputId: string; state: string; turnId: string }[] {
    return this.database.connection.prepare(`SELECT r.id,r.input_id,r.turn_id,i.state FROM self_awake_runs r JOIN inputs i ON i.id=r.input_id
      WHERE r.state='running' AND i.state!='queued' AND i.state!='running' ORDER BY r.created_at LIMIT 100`).all()
      .map(row => ({ id: String(row.id), inputId: String(row.input_id), state: String(row.state), turnId: String(row.turn_id) }))
  }

  parentJob(sessionId: string, turnId: string) {
    const row = this.database.connection.prepare(`SELECT jobs.id FROM jobs JOIN inputs ON inputs.id=jobs.input_id WHERE inputs.session_id=? AND inputs.turn_id=?`).get(sessionId, turnId)
    return row ? new JobRepository(this.database).read(String(row.id)) : undefined
  }

  context(sessionId: string, turnId: string) {
    const row = this.database.connection.prepare('SELECT id FROM self_awake_runs WHERE session_id=? AND turn_id=?').get(sessionId, turnId)
    new SessionOwnership(this.database).assert(sessionId)
    return { current_time: new Date().toISOString(), wakeSchedule: this.wakeSchedule(sessionId), run: row ? this.read(String(row.id)) : null }
  }

  ownsBackgroundSession(sessionId: string, userId: string): boolean {
    return Boolean(this.database.connection.prepare(`SELECT 1 FROM self_awake_submissions s
      JOIN jobs j ON j.id=s.job_id WHERE j.session_id=? AND s.user_id=? LIMIT 1`).get(sessionId, userId))
  }

  finalText(sessionId: string, turnId: string): string {
    const rows = this.database.connection.prepare("SELECT payload_json FROM events WHERE session_id=? AND turn_id=? AND kind='agent.message_end' ORDER BY seq DESC").all(sessionId, turnId)
    for (const row of rows) {
      const message = object(object(parseStoredIdentity(String(row.payload_json))).message)
      if (message.role !== 'assistant') continue
      return typeof message.content === 'string' ? message.content : Array.isArray(message.content)
        ? message.content.map(object).filter(block => block.type === 'text').map(block => String(block.text ?? '')).join('\n') : ''
    }
    return ''
  }

  execution(id: string) {
    const run = this.read(id)
    const row = this.database.connection.prepare('SELECT turn_id,action_result_json FROM self_awake_runs WHERE id=?').get(id)
    const events = this.database.connection.prepare("SELECT seq,kind,CASE WHEN kind='model.request' THEN json_object('requestId',json_extract(payload_json,'$.requestId'),'model',json_extract(payload_json,'$.model'),'provider',json_extract(payload_json,'$.provider')) ELSE payload_json END AS payload_json,created_at FROM events WHERE session_id=? AND turn_id=? AND kind NOT IN ('agent.message_update','agent.agent_end','agent.turn_end','agent.message_start','agent.tools_update') ORDER BY seq").all(run.sessionId, row?.turn_id ?? null)
    return { path: `eden-self-awake://${id}`, record: toJson({ run, notificationHistory: readNotificationHistory(this.database, id), recordNote: '执行记录省略流式文本快照、模型请求正文及重复消息容器；原始事件仍保存在数据库。', actionResult: row?.action_result_json ? JSON.parse(String(row.action_result_json)) : null, events: events.map(event => ({ kind: event.kind, payload: restoreEventContent(this.database.connection, parseStoredIdentity(String(event.payload_json))), createdAt: event.created_at })) }) }
  }

  private fromRow(row: Record<string, SQLOutputValue>) {
    const review = this.database.connection.prepare('SELECT decision,note,created_at FROM self_awake_run_reviews WHERE run_id=?').get(row.id!)
    const diaries = this.database.connection.prepare('SELECT * FROM self_awake_diaries WHERE run_id=? ORDER BY created_at,id').all(row.id!)
    const lastError = row.last_error === 'Self-awake input interrupted' && row.input_id
      ? this.inputFailure(String(row.session_id), String(row.input_id), 'interrupted')
      : row.last_error === null ? null : String(row.last_error)
    return { id: String(row.id), jobId: String(row.job_id), sessionId: String(row.session_id), schemaVersion: 'self-awake.v1', eventId: String(row.event_id),
      scheduledWake: new JobRepository(this.database).latestWakePlan(String(row.session_id), String(row.job_id)),
      outcomeReview: review ? { decision: String(review.decision), note: String(review.note), reviewedAt: Number(review.created_at) } : null,
      status: String(row.state), diaryCleared: Boolean(row.diary_cleared), request: toJson(JSON.parse(String(row.request_json))), decision: row.decision_json === null ? null : toJson(JSON.parse(String(row.decision_json))),
      authorSnapshot: toJson(parseStoredIdentity(String(row.author_json))), attempts: Number(row.attempts), lastError,
      startedAt: row.started_at === null ? null : Number(row.started_at), completedAt: row.completed_at === null ? null : Number(row.completed_at),
      createdAt: Number(row.created_at), updatedAt: Number(row.updated_at), diaries: diaries.map(diary => ({ id: String(diary.id), runId: String(diary.run_id),
        sessionId: String(diary.session_id), actorId: String(diary.actor_id), characterId: String(diary.character_id), title: String(diary.title),
        content: diary.content === 'Self-awake input interrupted' && lastError ? lastError : String(diary.content), mood: String(diary.mood), metadata: toJson(parseStoredIdentity(String(diary.metadata_json))), createdAt: Number(diary.created_at) })) }
  }
}
function object(value: unknown): Record<string, unknown> { return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {} }
