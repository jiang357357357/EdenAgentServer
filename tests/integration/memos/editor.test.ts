import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { EdenDatabase } from '@eden/store'
import { withAccount } from '../../../src/modules/accounts/index.ts'
import { memoInfoSchema } from '@eden/api'
import { memoRoutes } from '../../../src/transport/rpc/memo.routes.ts'
import { MemoRepository, MemoNotifications, memoDispatcher, memoTools } from '../../../src/modules/memos/index.ts'
import { JobRepository } from '../../../src/modules/jobs/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'

const anchor = Date.parse('2031-01-20T12:00Z')
function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ['Date'], now: anchor - 2 * 86400000 })
  const db = new EdenDatabase(':memory:', 'local'),
    jobs = new JobRepository(db)
  const memos = new MemoRepository(db, jobs),
    inbox = new MemoNotifications(db)
  const repo = new SessionRepository(db, 'local'),
    sessions = new SessionService(repo, undefined)
  const dispatch = memoDispatcher(db, memos, inbox, jobs, sessions)
  t.after(async () => {
    await sessions.close()
    db.close()
  })
  const routes = memoRoutes(memos, inbox)
  const deliver = (at: number) => {
    t.mock.timers.setTime(at)
    while (true) {
      const job = jobs.claim()
      if (!job) break
      dispatch(job)
    }
  }
  return { db, repo, memos, inbox, deliver, create: routes['memo.create']!, update: routes['memo.update']! }
}
const edenSchedule = { anchor, minutes: [15, 60] }
test('adding a personal reminder keeps the source chat without asking it to deliver', async t => {
  const f = fixture(t)
  const session = f.repo.create('来源会话')
  const memo = memoInfoSchema.parse(await f.create({
    kind: 'note', title: '阅读', relatedSessionId: session.id,
  }))
  await f.update({ id: memo.id, patch: {
    remindAt: anchor, delivery: { channel: 'app' }, metadata: { edenInboxOnly: true },
  } })
  f.deliver(anchor)
  assert.equal(f.inbox.list()[0]?.memo.id, memo.id)
  assert.equal(f.memos.read(memo.id).relatedSessionId, session.id)
  assert.equal(f.memos.read(memo.id).lastTriggeredAt, anchor)
})
test('memo inbox counts beyond the page and marks only reminders present at click time', async t => {
  const f = fixture(t)
  const routes = memoRoutes(f.memos, f.inbox)
  const memo = memoInfoSchema.parse(await f.create({
    kind: 'reminder', title: '出发', delivery: { channel: 'app' }, remindAt: anchor, metadata: { edenSchedule },
  }))
  f.deliver(anchor - 3600000)
  f.deliver(anchor - 900000)
  const snapshot = f.inbox.inbox(1)
  assert.equal(snapshot.unread, 2)
  withAccount({ key: 'other', userId: '2', coreBaseUrl: 'http://localhost' }, () => {
    assert.deepEqual(f.inbox.inbox(), { unread: 0, through: 0, items: [] })
    assert.equal(f.inbox.acknowledgeAll(snapshot.through).changed, 0)
    assert.throws(() => f.memos.read(memo.id))
  })
  assert.equal(snapshot.items.length, 1)
  assert.deepEqual(await routes['memo.notification.inbox']!({ limit: 1 }), snapshot)
  f.deliver(anchor)
  const ack = () => routes['memo.notification.acknowledgeAll']!({ through: snapshot.through })
  assert.deepEqual(await ack(), { changed: 2 })
  assert.deepEqual(await ack(), { changed: 0 })
  assert.equal(f.inbox.inbox().unread, 1)
  assert.equal(f.inbox.inbox().items[0]?.readAt, null)
  assert.deepEqual(await routes['memo.read']!({ id: memo.id }), f.memos.read(memo.id))
})
test('lead reminders deliver once each and at event time, even after editing and recovery', async (t) => {
  const f = fixture(t)
  const item = memoInfoSchema.parse(
    await f.create({
      kind: 'reminder',
      title: '出发',
      delivery: { channel: 'app' },
      remindAt: anchor,
      metadata: { edenSchedule },
    }),
  )
  assert.equal(item.remindAt, anchor - 3600000)
  f.deliver(anchor - 3600000)
  assert.equal(f.inbox.list().length, 1)
  const edit = memoInfoSchema.parse(
    await f.update({ id: item.id, patch: { title: '开会', remindAt: anchor, metadata: { edenSchedule } } }),
  )
  assert.equal(edit.remindAt, anchor - 900000)
  f.memos.recoverSchedules()
  f.deliver(anchor - 900000)
  assert.equal(f.memos.read(item.id).status, 'active')
  f.deliver(anchor)
  assert.equal(f.memos.read(item.id).status, 'done')
  assert.equal(f.memos.read(item.id).completedAt, anchor)
  f.memos.recoverSchedules()
  f.deliver(anchor + 86400000)
  assert.equal(f.inbox.list().length, 3)
  assert.equal(f.memos.next(), null)
})
test('only a task can be completed manually, even after a notification or the last step', async (t) => {
  const f = fixture(t)
  const routes = memoRoutes(f.memos, f.inbox)
  const complete = routes['memo.complete']!
  const items = []
  for (const kind of ['note', 'reminder', 'todo']) {
    const item = memoInfoSchema.parse(
      await f.create({ title: kind, kind, remindAt: anchor, delivery: { channel: 'app' } }),
    )
    items.push(item)
    if (kind !== 'todo') {
      await assert.rejects(complete({ id: item.id }))
      await assert.rejects(f.update({ id: item.id, patch: { status: 'done' } }))
    }
  }
  f.deliver(anchor)
  assert.deepEqual(
    items.map((item) => f.memos.read(item.id).status),
    ['active', 'done', 'active'],
  )
  const todo = items[2]!
  await f.update({ id: todo.id, patch: { metadata: { edenSteps: [{ title: '记录结果', done: true }] } } })
  assert.equal(f.memos.read(todo.id).status, 'active')
  await complete({ id: todo.id })
  assert.equal(f.memos.read(todo.id).status, 'done')
  const reminder = items[1]!
  await assert.rejects(f.update({ id: reminder.id, patch: { status: 'active' } }))
  await f.update({ id: reminder.id, patch: { status: 'active', remindAt: anchor + 60000 } })
  assert.equal(f.memos.read(reminder.id).completedAt, null)
  f.deliver(anchor + 60000)
  assert.equal(f.memos.read(reminder.id).completedAt, anchor + 60000)
})
test('recurring reminder schedules next until cancelled and never completes a task', async (t) => {
  const f = fixture(t)
  const item = memoInfoSchema.parse(
    await f.create({
      title: '休息',
      kind: 'reminder',
      remindAt: anchor,
      repeatRule: 'DAILY',
      delivery: { channel: 'app' },
    }),
  )
  f.deliver(anchor)
  const next = f.memos.read(item.id)
  assert.equal(next.status, 'active')
  assert.equal(next.completedAt, null)
  assert.equal(next.remindAt, anchor + 86400000)
  await f.update({ id: item.id, patch: { status: 'cancelled' } })
  f.deliver(anchor + 86400000)
  assert.equal(f.inbox.list().length, 1)
  assert.equal(f.memos.read(item.id).status, 'cancelled')
})
test('editing a snoozed lead keeps it pending until the revised time', async (t) => {
  const f = fixture(t)
  const item = memoInfoSchema.parse(
    await f.create({
      kind: 'reminder',
      title: '通知',
      delivery: { channel: 'app' },
      remindAt: anchor,
      metadata: { edenSchedule },
    }),
  )
  const id = item.id
  await f.update({ id, patch: { snoozedUntil: anchor - 1800000 } })
  await f.update({ id, patch: { content: '提醒内容', remindAt: anchor, metadata: { edenSchedule } } })
  f.deliver(anchor - 3600000)
  assert.equal(f.inbox.list().length, 0)
  f.deliver(anchor - 1800000)
  assert.equal(f.inbox.list().length, 1)
  assert.equal(f.memos.read(id).status, 'active')
  f.deliver(anchor)
  assert.equal(f.memos.read(id).status, 'done')
})
test('repeat times follow the event, including a lead that coincides with another event', async (t) => {
  const f = fixture(t)
  const row = memoInfoSchema.parse(
    await f.create({
      title: '晨读',
      kind: 'todo',
      delivery: { channel: 'app' },
      dueAt: anchor,
      repeatRule: 'DAILY',
      metadata: { edenSchedule: { anchor, minutes: [1440, 30] } },
    }),
  )
  f.deliver(anchor - 86400000)
  f.deliver(anchor - 1800000)
  f.deliver(anchor)
  assert.equal(f.inbox.list().length, 3)
  assert.equal(f.memos.read(row.id).remindAt, anchor + 86400000 - 1800000)
})
test('invalid stages, blank steps and duplicate lead times roll back', async (t) => {
  const f = fixture(t)
  for (const metadata of [
    { edenSteps: [{ title: ' ' }] },
    { edenSchedule: { anchor, minutes: [5, 5] } },
    { edenGoal: { start: '2031-01-01', stages: [{ title: '第一阶段', date: '2030-12-31' }] } },
  ]) {
    await assert.rejects(f.create({ title: '测试', kind: 'todo', metadata }))
  }
  assert.equal(f.memos.list().length, 0)
})
test('authorized agent can create and edit a checklist without losing its deadline', async (t) => {
  const f = fixture(t)
  const session = f.repo.create('清单测试')
  const permissions = new PermissionService(f.db, f.repo.events)
  permissions.setMode('takeover')
  const tools = memoTools(f.memos, permissions, session.id, session.id)
  const run = async (name: string, params: Record<string, unknown>) =>
    memoInfoSchema.parse(
      await tools
        .find((tool) => tool.name === name)!
        .execute(params, { callId: name, signal: new AbortController().signal }),
    )
  const item = await run('create_memo', {
    title: '交付',
    kind: 'todo',
    dueAt: anchor,
    advanceMinutes: [30],
    steps: [{ title: '验收' }],
  })
  assert.equal(item.remindAt, anchor - 1800000)
  const result = await run('update_memo', { id: item.id, patch: {}, steps: [{ title: '验收', done: true }] })
  assert.deepEqual(result.metadata, {
    edenSteps: [{ title: '验收', done: true }],
    edenSchedule: { anchor, minutes: [30] },
  })
  assert.equal(result.dueAt, anchor)
})
