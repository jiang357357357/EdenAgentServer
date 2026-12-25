import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { EdenDatabase } from '@eden/store'
import { memoCreateSchema, memoInfoSchema } from '@eden/api'
import { memoRoutes } from '../../../src/transport/rpc/memo.routes.ts'
import { memoTools } from '../../../src/modules/memos/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { JobRepository } from '../../../src/modules/jobs/index.ts'
import { MemoRepository, MemoNotifications, memoDispatcher } from '../../../src/modules/memos/index.ts'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import { memoToolSchemas } from '../../../src/modules/memos/tool-schemas.ts'
import { MemoDeliveryRepository } from '../../../src/modules/memos/delivery-repository.ts'

function fixture(t: TestContext) {
  const db = new EdenDatabase(':memory:', 'local')
  const sessions = new SessionService(new SessionRepository(db, 'local'), undefined)
  const jobs = new JobRepository(db),
    memos = new MemoRepository(db, jobs),
    notifications = new MemoNotifications(db)
  const dispatch = memoDispatcher(db, memos, notifications, jobs, sessions)
  t.after(async () => {
    await sessions.close()
    db.close()
  })
  return { db, jobs, memos, notifications, dispatch }
}
test('agent drafts wait for RPC confirmation, agent check-in only finishes one day', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(start + 'T09:00') })
  const { memos, db, jobs, notifications } = fixture(t)
  const sessions = new SessionRepository(db, 'local'),
    session = sessions.create('Reading')
  const permissions = new PermissionService(db, sessions.events)
  permissions.setMode('takeover')
  const tools = memoTools(memos, permissions, session.id, session.id)
  const create = tools.find((tool) => tool.name === 'create_memo')!
  const update = tools.find((tool) => tool.name === 'update_memo')!
  const context = { callId: 'draft', signal: new AbortController().signal }
  const draft = memoInfoSchema.parse(
    await create.execute({ title: '阅读', goal }, context),
  )
  assert.equal(draft.remindAt, null)
  assert.equal(jobs.list({}).length, 0)
  const request = {
    id: draft.id,
    patch: { metadata: { edenGoal: { ...goal, draft: false } } },
    expectedUpdatedAt: draft.updatedAt,
  }
  const confirm = memoRoutes(memos, notifications)['memo.update']!
  const active = memoInfoSchema.parse(await confirm(request))
  assert.equal(active.remindAt, null)
  await assert.rejects(confirm(request))
  const checked = memoInfoSchema.parse(
    await update.execute({ id: draft.id, patch: {}, checkInToday: true }, { ...context, callId: 'check' }),
  )
  assert.equal(checked.status, 'active')
  assert.equal(checked.remindAt, null)
})
const start = '2030-01-07'
const goal = {
  start,
  end: '2030-01-09',
  days: [1, 3],
}
const plan = (edenGoal: object) => memoCreateSchema.parse({ title: '阅读', kind: 'todo', metadata: { edenGoal } })
test('goal check-in, pause, end date and stale revision are independent', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(start + 'T09:00') })
  const { memos } = fixture(t)
  const item = memos.create(plan(goal))
  assert.equal(item.remindAt, null)
  const update = (changes: object) => memos.update(item.id, { metadata: { edenGoal: { ...goal, ...changes } } })
  const checked = update({ checks: [start], target: '阅读\n笔记' })
  assert.deepEqual((checked.metadata as {edenGoal:{tasksDone:number[]}}).edenGoal.tasksDone,[0,1])
  assert.equal(checked.status, 'active')
  assert.equal(checked.remindAt, null)
  assert.throws(() => memos.update(item.id, { title: 'old' }, item.updatedAt))
  assert.equal(update({ paused: true }).remindAt, null)
  assert.equal(update({ draft: true }).remindAt, null)
  assert.equal(update({ checks: [] }).remindAt, item.remindAt)
  assert.throws(() => update({ end: '2030-01-06' }))
  assert.throws(() => update({ days: [] }))
  assert.throws(() => update({ checks: [start, start] }))
  assert.equal(memos.update(item.id, { status: 'done' }).remindAt, null)
})
test('legacy stages and notes survive a shorter goal period and check-in', t => {
  t.mock.timers.enable({ apis: ['Date'], now: new Date(start + 'T09:00') })
  const { db, memos } = fixture(t)
  const item = memos.create({ ...plan(goal), content: '旧备注' })
  const stages = [{ title: '旧阶段', done: true, date: goal.end }]
  db.connection.prepare('UPDATE memos SET metadata_json=? WHERE id=?')
    .run(JSON.stringify({ edenGoal: { ...goal, stages } }), item.id)
  const saved = memos.update(item.id, { metadata: { edenGoal: { ...goal, end: start, checks: [start] } } })
  assert.deepEqual((saved.metadata as {edenGoal:{stages:unknown}}).edenGoal.stages, stages)
  assert.equal(saved.content, '旧备注')
  assert.ok(!memoToolSchemas.create_memo.safeParse({title:'阅读',goal:{...goal,stages}}).success)
})
test('legacy goal times and Sunday review cannot schedule or dispatch notifications', t => {
  const { memos, jobs, notifications, dispatch, db } = fixture(t)
  const legacy = { ...goal, times: ['20:00'], review: true, mode: 'ask' }
  const item = memos.create({ ...plan(legacy), priority: 'high', remindAt: Date.now() })
  assert.equal(item.priority, 'normal')
  assert.equal(item.remindAt, null)
  assert.equal(jobs.list({}).length, 0)
  const at = Date.now() - 1000
  db.connection.prepare('UPDATE memos SET metadata_json=?, remind_at=?, priority=? WHERE id=?')
    .run(JSON.stringify({edenGoal:legacy}), at, 'high', item.id)
  memos.recoverSchedules()
  assert.equal(memos.next(),null)
  assert.equal(jobs.list({}).length, 0)
  const restored = memos.read(item.id)
  assert.deepEqual(restored.metadata, item.metadata)
  assert.equal(restored.priority, 'normal')
  const deliveries = new MemoDeliveryRepository(db, memos, notifications, jobs)
  for (const historical of [false, true]) {
    assert.equal(deliveries.current({
      jobId: 'old', sessionId: '', requestId: 'old', memo: { ...item, metadata: {edenGoal: legacy} },
      target: {}, attempts: 0, advanceMemo: !historical, historical,
    }), false)
  }
  jobs.schedule({kind:'memo.reminder', sessionId:null, dueAt:at,
    payload:{memoId:item.id,revision:item.updatedAt,occurrence:at}, key:'legacy-goal',causationId:'legacy',depth:0})
  dispatch(jobs.claim()!)
  assert.equal(notifications.list().length, 0)
  assert.equal(memos.read(item.id).status, 'active')
  assert.equal(jobs.claim(),undefined)
})
test('no-session app deadline reaches inbox and weekly recurrence remains active', (t) => {
  const { memos, jobs, notifications, dispatch } = fixture(t)
  const dueAt = Date.now() - 500
  const item = memos.create(
    memoCreateSchema.parse({ title: '周报', dueAt, delivery: { channel: 'app' }, repeatRule: 'WEEKLY' }),
  )
  dispatch(jobs.claim()!)
  assert.equal(notifications.list()[0]?.memo.id, item.id)
  assert.equal(memos.read(item.id).remindAt, dueAt + 7 * 86400000)
})
test('tool accepts a goal plan without arbitrary metadata or generated check-ins', () => {
  const create = memoToolSchemas.create_memo
  assert.ok(create.safeParse({ title: '阅读', goal }).success)
  for (const option of [{times:['12:00']},{review:true},{mode:'ask'}])
    assert.ok(!create.safeParse({ title:'阅读',goal:{...goal,...option} }).success)
  assert.ok(!create.safeParse({ title: '阅读', goal: { ...goal, checks: [start] } }).success)
  assert.ok(!create.safeParse({ title: '阅读', metadata: {} }).success)
})
