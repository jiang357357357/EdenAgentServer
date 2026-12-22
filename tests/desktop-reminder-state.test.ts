import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../src/modules/sessions/index.ts'
import { DesktopReminderRepository } from '../src/modules/notifications/index.ts'

test('desktop display acknowledgements and closing persist once with their events', () => {
  const db = new EdenDatabase(':memory:', 'local')
  try {
    const sessions = new SessionRepository(db, 'local'), session = sessions.create('Reminder')
    const reminders = new DesktopReminderRepository(sessions)
    const inputs = new InputRepository(db, sessions.events)
    inputs.enqueue(session.id, 'Reminder', 'reminder-input')
    const input = inputs.claim(session.id)!
    const created = reminders.create(session.id, input.turnId, { title: 'Break', message: 'Drink water' }, 'reminder-1')
    assert.deepEqual(reminders.list({}), [created])
    const displayed = reminders.transition(created.id, 'displayed')
    assert.equal(displayed.state, 'displayed'); assert.ok(displayed.displayedAt)
    assert.deepEqual(reminders.list({}), [displayed], 'displayed reminders remain visible until the user closes them')
    assert.deepEqual(reminders.transition(created.id, 'displayed'), displayed)
    const closed = reminders.transition(created.id, 'closed')
    assert.deepEqual(reminders.list({}), [])
    assert.deepEqual(reminders.list({ includeClosed: true }), [closed])
    assert.equal(closed.displayedAt, displayed.displayedAt); assert.ok(closed.closedAt)
    assert.equal(reminders.transition(created.id, 'displayed').state, 'closed')
    assert.equal(sessions.events.list(session.id).filter(event => event.kind === 'desktop.reminder.displayed').length, 1)
  } finally { db.close() }
})

test('reminder preserves its speaker and routes internal wake notifications to a personal chat only', () => {
  const db = new EdenDatabase(':memory:', 'local')
  try {
    const sessions = new SessionRepository(db, 'local')
    const reminders = new DesktopReminderRepository(sessions)
    const inputs = new InputRepository(db, sessions.events)
    const people = [{ actorId: 1, characterId: 11 }, { actorId: 2, characterId: 22, characterName: 'Rio', avatarUrl: '/media/rio.jpg' }]
    const group = sessions.create('group', people)
    const wake = sessions.create('wake', [people[1]!], {}, { purpose: 'self_awake', sourceChannel: 'internal' })
    for (const session of [group, wake]) {
      inputs.enqueue(session.id, 'Reminder', session.id)
      const input = inputs.claim(session.id)!
      const item = reminders.create(session.id, input.turnId, { title: 'Tea', message: 'Ready' }, session.id, 2)
      assert.deepEqual(item.author, { ...people[1], actorName: '' })
      inputs.finish(input)
    }
    assert.equal(reminders.list({}).find(row => row.sessionId === wake.id)?.chatSessionId, null)
    const personal = sessions.create('personal', [people[1]!])
    assert.equal(reminders.list({}).find(row => row.sessionId === wake.id)?.chatSessionId, personal.id)
  } finally { db.close() }
})
