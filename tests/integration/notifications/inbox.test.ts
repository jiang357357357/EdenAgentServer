import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'
import { withAccount } from '../../../src/modules/accounts/index.ts'
import { DesktopReminderRepository } from '../../../src/modules/notifications/index.ts'
import { NotificationInbox } from '../../../src/modules/notifications/inbox.ts'
import { roleReminderFixture } from '../memos/role-reminder-fixture.ts'

test('inbox survives restart, separates accounts, preserves new arrivals and never closes a reminder', t => {
  const dir = mkdtempSync(join(tmpdir(), 'eden-inbox-'))
  const file = join(dir, 'inbox.sqlite')
  let db = new EdenDatabase(file, 'local')
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }) })
  const sessions = new SessionRepository(db, 'local')
  const reminders = new DesktopReminderRepository(sessions)
  const inbox = new NotificationInbox(db)
  const session = sessions.create('Project')
  const inputs = new InputRepository(db, sessions.events)
  inputs.enqueue(session.id, 'Hello', 'inbox-test')
  const turn = inputs.claim(session.id)!
  const item = reminders.create(session.id, turn.turnId, { title: 'Break', message: 'Drink water' }, 'test')
  const first = inbox.list()
  assert.equal(first.unread, 1)
  withAccount({ key: 'other', userId: '2', coreBaseUrl: 'http://localhost' }, () => {
    assert.equal(inbox.list().items.length, 0)
    assert.equal(inbox.read({ through: first.through }).changed, 0)
  })
  inputs.finish(turn)
  assert.equal(inbox.list().unread, 2)
  assert.equal(inbox.read({ through: first.through }).changed, 1)
  assert.equal(reminders.read(item.id).state, 'pending')
  db.close()
  db = new EdenDatabase(file, 'local')
  const restored = new NotificationInbox(db)
  assert.equal(restored.list().unread, 1)
  assert.equal(restored.list({ filter: 'session' }).items.length, 1)
  assert.equal(restored.read({ seq: restored.list().through }).changed, 1)
  assert.equal(restored.list().unread, 0)
  assert.equal(restored.list().items.length, 2)
  assert.equal(restored.list({ filter: 'session' }).items[0]!.sessionId, session.id)
  const reopened = new SessionRepository(db, 'local')
  const queue = new InputRepository(db, reopened.events)
  queue.enqueue(session.id, 'More', 'batch-test')
  const next = queue.claim(session.id)!
  const desktop = new DesktopReminderRepository(reopened)
  for (let i = 0; i < 32; i++) {
    const reminder = desktop.create(session.id, next.turnId, { title: 'Title', message: 'Details' }, 'batch-' + i)
    if (i === 0) desktop.transition(reminder.id, 'closed')
  }
  const page = restored.list({ filter: 'desktop' })
  assert.equal(page.unread, 31)
  assert.equal(page.more, true)
  assert.equal(restored.list({ before: page.items[29]!.seq, filter: 'desktop' }).items.length, 3)
})

test('memo and inbox share read status independently of delivery', async t => {
  const f = await roleReminderFixture(t, 'app')
  f.create(); f.stage()
  const inbox = new NotificationInbox(f.database)
  const row = inbox.list({ filter: 'memo' }).items[0]!
  assert.equal(row.read, false)
  assert.equal(inbox.read({ seq: Number(row.seq) }).changed, 1)
  assert.ok(f.notifications.list()[0]!.readAt)
  assert.equal(f.writes.length, 0)
})
