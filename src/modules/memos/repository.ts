import { recordFilter, ownRecord } from '../accounts/index.ts'
import { SessionOwnership } from '../accounts/index.ts'
import { JobRepository } from '../jobs/index.ts'
import { scheduleMemo } from './scheduling.ts'
import { invalidateInbox } from '../../foundation/inbox-events.ts'
import { goalOf, normalizeGoal, prepareGoal } from './goals.ts'
import { advanced,nextAlert,preparePlan } from './plans.ts'
import { readMemoCursor, writeMemoCursor } from './page-cursor.ts'
import { memoPageRequestSchema, type MemoPageRequest } from '@eden/api'
import { nextMemoOccurrence } from './repeat.ts'
import { memoCreateSchema, memoPatchSchema, memoInfoSchema, memoIdSchema, memoIntegerSchema, memoListSchema } from '@eden/api'
import type { MemoInput, MemoPatch, MemoInfo } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { SQLOutputValue } from 'node:sqlite'

const pending = "status='active' AND json_type(metadata_json,'$.edenGoal') IS NULL AND COALESCE(snoozed_until,remind_at,due_at) IS NOT NULL AND (last_triggered_at IS NULL OR last_triggered_at < COALESCE(snoozed_until,remind_at,due_at))"

export class MemoRepository {
  constructor(private readonly database: EdenDatabase, private readonly jobs = new JobRepository(database)) {}

  create(value: MemoInput, operationKey?: string, originTurnId?: string): MemoInfo {
    const input = memoCreateSchema.parse(value)
    if (input.relatedSessionId) new SessionOwnership(this.database).assert(input.relatedSessionId)
    return this.database.transaction(() => {
      if (operationKey) {
        const existing = this.database.connection.prepare('SELECT * FROM memos WHERE operation_key=?').get(operationKey)
        if (existing) return this.read(Number(existing.id))
      }
      if (input.relatedSessionId && !this.database.connection.prepare("SELECT 1 FROM sessions WHERE id=? AND status='active'").get(input.relatedSessionId)) throw new Error('Memo session is not active')
      prepareGoal(input)
      preparePlan(input)
      validateLifecycle(input)
      const now = Date.now()
      const result = this.database.connection.prepare(`INSERT INTO memos
        (title,content,kind,status,priority,remind_at,due_at,repeat_rule,related_session_id,metadata_json,completed_at,created_at,updated_at,operation_key,snoozed_until,delivery_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(input.title, input.content, input.kind, input.status, input.priority,
          input.remindAt, input.dueAt, input.repeatRule, input.relatedSessionId, JSON.stringify(input.metadata), input.status === 'done' ? now : null, now, now, operationKey ?? null, input.snoozedUntil, JSON.stringify(input.delivery ?? { channel: 'auto' }))
      ownRecord(this.database, 'memo', Number(result.lastInsertRowid), input.relatedSessionId)
      const memo = this.read(Number(result.lastInsertRowid))
      if (originTurnId && input.relatedSessionId) this.database.connection.prepare(`INSERT INTO qq_memo_origins
        SELECT ?,session_id,operator_qq,origin_json FROM qq_group_inputs WHERE session_id=? AND turn_id=?`)
        .run(memo.id, input.relatedSessionId, originTurnId)
      scheduleMemo(this.jobs, memo)
      return memo
    })
  }

  recoverSchedules(): void {
    let cursor = 0
    for (;;) {
      const rows = this.database.connection.prepare(`SELECT * FROM memos WHERE ${pending} AND id>? ORDER BY id LIMIT 200`).all(cursor)
      if (!rows.length) return
      this.database.transaction(() => { for (const row of rows) scheduleMemo(this.jobs, fromRow(row)) })
      cursor = Number(rows.at(-1)!.id)
    }
  }

  read(id: number): MemoInfo {
    const value = memoIdSchema.parse({ id })
    const row = this.database.connection.prepare(`SELECT * FROM memos WHERE ${recordFilter(this.database, 'memo', 'id')} AND id=?`).get(value.id)
    if (!row) throw new Error('Memo not found in this world')
    return fromRow(row)
  }

  list(limit = 80, query?: string | null): MemoInfo[] {
    const input = memoListSchema.parse({ limit, query })
    const search = input.query?.trim() ?? ''
    return this.database.connection.prepare(`SELECT * FROM memos WHERE ${recordFilter(this.database, 'memo', 'id')} AND (?='' OR instr(lower(title),lower(?))>0 OR instr(lower(content),lower(?))>0)
      ORDER BY updated_at DESC,id DESC LIMIT ?`).all(search, search, search, input.limit).map(fromRow)
  }

  page(value: MemoPageRequest = {}) {
    const input = memoPageRequestSchema.parse(value), search = input.query?.trim() ?? ''
    const cursor = readMemoCursor(input.cursor, search)
    const boundary = cursor ? 'AND (updated_at < ? OR (updated_at = ? AND id < ?))' : ''
    const rows = this.database.connection.prepare(`SELECT * FROM memos WHERE ${recordFilter(this.database, 'memo', 'id')}
      AND (?='' OR instr(lower(title),lower(?))>0 OR instr(lower(content),lower(?))>0) ${boundary}
      ORDER BY updated_at DESC,id DESC LIMIT ?`).all(search, search, search,
        ...cursor ? [cursor.updatedAt, cursor.updatedAt, cursor.id] : [], input.limit + 1)
    const hasMore = rows.length > input.limit, items = rows.slice(0, input.limit).map(fromRow), last = items.at(-1)
    return { items, hasMore, nextCursor: hasMore && last ? writeMemoCursor(last.updatedAt, last.id, search) : null }
  }

  update(id: number, patch: MemoPatch, expectedUpdatedAt?: number): MemoInfo {
    const parsed = memoPatchSchema.parse(patch)
    return this.database.transaction(() => {
      const current = this.read(id)
      if (expectedUpdatedAt !== undefined && current.updatedAt !== expectedUpdatedAt) throw new Error('Memo changed during approval')
      const input = memoCreateSchema.parse({ ...pickInput(current), ...parsed })
      prepareGoal(input,current)
      preparePlan(input,current)
      validateLifecycle(input, current)
      const now = Math.max(Date.now(), current.updatedAt + 1)
      this.database.connection.prepare(`UPDATE memos SET title=?,content=?,kind=?,status=?,priority=?,remind_at=?,due_at=?,repeat_rule=?,metadata_json=?,completed_at=?,updated_at=?,snoozed_until=?,delivery_json=? WHERE id=?`)
        .run(input.title, input.content, input.kind, input.status, input.priority, input.remindAt, input.dueAt, input.repeatRule,
          JSON.stringify(input.metadata), input.status === 'done' ? current.completedAt ?? now : null, now, input.snoozedUntil, JSON.stringify(input.delivery ?? { channel: 'auto' }), id)
      const memo = this.read(id)
      scheduleMemo(this.jobs, memo)
      return memo
    })
  }

  due(before = Date.now(), limit = 80): MemoInfo[] {
    memoIntegerSchema.parse(before)
    const count = memoListSchema.parse({ limit }).limit
    return this.database.connection.prepare(`SELECT * FROM memos WHERE ${recordFilter(this.database, 'memo', 'id')} AND ${pending} AND COALESCE(snoozed_until,remind_at,due_at)<=?
      ORDER BY COALESCE(snoozed_until,remind_at,due_at),id LIMIT ?`).all(before, count).map(fromRow)
  }

  next(after = Date.now()): MemoInfo | null {
    memoIntegerSchema.parse(after)
    const row = this.database.connection.prepare(`SELECT * FROM memos WHERE ${recordFilter(this.database, 'memo', 'id')} AND ${pending} AND COALESCE(snoozed_until,remind_at,due_at)>=?
      ORDER BY COALESCE(snoozed_until,remind_at,due_at),id LIMIT 1`).get(after)
    return row ? fromRow(row) : null
  }

  markTriggered(records: Pick<MemoInfo, 'id' | 'updatedAt'>[], at = Date.now()): MemoInfo[] {
    memoIntegerSchema.parse(at)
    return this.database.transaction(() => records.map(record => this.deliveredInTransaction(record.id, record.updatedAt, at)))
  }

  deliveredInTransaction(id: number, revision: number, at = Date.now()): MemoInfo {
    if (!this.database.inTransaction) throw new Error('Memo delivery requires an owning transaction')
    const current = this.read(id)
    if (current.updatedAt !== revision) throw new Error('Memo changed during dispatch')
    const now = Math.max(Date.now(), current.updatedAt + 1)
    if (goalOf(current)) return current
    const plan=advanced(current)
    const after=Math.max(at,current.remindAt??at)
    const next = plan ? nextAlert(plan,current.repeatRule,after)
      : nextMemoOccurrence(current.repeatRule, current.remindAt ?? current.dueAt ?? at, at)
    // Only a confirmed final delivery ends a reminder. A note, task or goal keeps its own state.
    const finished = current.kind === 'reminder' && next === null
    this.database.connection.prepare(`UPDATE memos SET last_triggered_at=?,remind_at=?,updated_at=?,
      snoozed_until=NULL,status=?,completed_at=? WHERE id=?`)
      .run(at, next ?? current.remindAt, now, finished ? 'done' : current.status,
        finished ? at : current.completedAt, id)
    invalidateInbox(this.database)
    const result = this.read(id)
    scheduleMemo(this.jobs, result)
    return result
  }

}

function validateLifecycle(input: MemoInput, current?: MemoInfo) {
  const completing = input.status === 'done' && (current?.status !== 'done' || current.kind !== input.kind)
  if (completing && input.kind !== 'todo')
    throw Error(input.kind === 'note' ? '备忘可以归档，不需要标记完成' : '提醒会在最后一次通知送达后自动结束')
  if (completing && goalOf(input)?.draft) throw Error('请先确认目标计划')
  if (input.kind !== 'reminder' || input.status !== 'active') return
  const at = input.snoozedUntil ?? input.remindAt ?? input.dueAt
  if (at === null) throw Error('请选择提醒时间')
  if (current?.lastTriggeredAt != null && at <= current.lastTriggeredAt)
    throw Error('请重新选择晚于上次通知的提醒时间')
}

function pickInput(value: MemoInfo): MemoInput {
  const { id, source, lastTriggeredAt, completedAt, createdAt, updatedAt, ...input } = value
  return input
}
function fromRow(row: Record<string, SQLOutputValue>): MemoInfo {
  const memo = memoInfoSchema.parse({ delivery: JSON.parse(String(row.delivery_json)), id: row.id, title: row.title, content: row.content, kind: row.kind, status: row.status,
    source: row.source, snoozedUntil: row.snoozed_until, priority: row.priority, remindAt: row.remind_at, dueAt: row.due_at, repeatRule: row.repeat_rule, relatedSessionId: row.related_session_id,
    lastTriggeredAt: row.last_triggered_at, completedAt: row.completed_at, metadata: JSON.parse(String(row.metadata_json)),
    createdAt: row.created_at, updatedAt: row.updated_at })
  normalizeGoal(memo)
  return memo
}
