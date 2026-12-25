import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../src/modules/sessions/index.ts'
import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'

test('broadcast listeners observe committed data; failed input writes never publish', () => {
  const database = new EdenDatabase(':memory:', 'local')
  const repository = new SessionRepository(database, 'local')
  const session = repository.create('Durability')
  const inputs = new InputRepository(database, repository.events)
  const seen: string[] = []
  repository.events.subscribe(event => {
    assert.ok(database.connection.prepare('SELECT id FROM events WHERE id=?').get(event.id))
    seen.push(event.kind)
  })
  try {
    database.connection.exec("CREATE TRIGGER fail_inputs BEFORE INSERT ON events WHEN NEW.kind='input.queued' BEGIN SELECT RAISE(ABORT, 'disk simulation'); END")
    assert.throws(() => inputs.enqueue(session.id, 'Must roll back', 'one'))
    assert.equal(database.connection.prepare('SELECT count(*) AS count FROM inputs').get()?.count, 0)
    assert.deepEqual(seen, [])
    database.connection.exec('DROP TRIGGER fail_inputs')
    inputs.enqueue(session.id, 'Accepted', 'one')
    assert.deepEqual(seen, ['input.queued'])
  } finally { database.close() }
})

test('recovery interrupts in-flight work and marks uncertain effects unknown', () => {
  const database = new EdenDatabase(':memory:', 'local')
  const repository = new SessionRepository(database, 'local')
  const session = repository.create('Recovery')
  const inputs = new InputRepository(database, repository.events)
  try {
    inputs.enqueue(session.id, 'Effect', 'one')
    const input = inputs.claim(session.id)!
    database.connection.prepare('INSERT INTO tool_operations(id,session_id,turn_id,tool_name,revision,state,result_json,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run('effect', session.id, input.turnId, 'external', '1', 'running', null, 1, 1)
    assert.equal(inputs.recoverInterrupted(), 1)
    assert.equal(inputs.claim(session.id), undefined)
    assert.equal(database.connection.prepare("SELECT state FROM tool_operations WHERE id='effect'").get()?.state, 'unknown')
    assert.equal(inputs.recoverInterrupted(), 0)
  } finally { database.close() }
})

test('restart holds unstarted user input while leaving scheduled job input to its owner', () => {
  const database = new EdenDatabase(':memory:', 'local')
  const repository = new SessionRepository(database, 'local')
  const userSession = repository.create('User input')
  const jobSession = repository.create('Scheduled input')
  const inputs = new InputRepository(database, repository.events)
  try {
    const user = inputs.enqueue(userSession.id, 'Do this later', 'user')
    const job = inputs.enqueue(jobSession.id, 'Scheduled work', 'job', { job: { id: 'scheduled', kind: 'self_awake' } })
    assert.equal(inputs.recoverInterrupted(), 0)
    assert.equal(database.connection.prepare('SELECT state FROM inputs WHERE id=?').get(user.inputId)?.state, 'held')
    assert.equal(database.connection.prepare('SELECT state FROM inputs WHERE id=?').get(job.inputId)?.state, 'queued')
    assert.deepEqual(inputs.pendingSessions(), [jobSession.id])
    assert.equal(inputs.recoverInterrupted(), 0)
    assert.equal(database.connection.prepare('SELECT state FROM inputs WHERE id=?').get(user.inputId)?.state, 'held')
  } finally { database.close() }
})

test('batching cannot cross channels, configuration, tasks, attachments or the quiet interval', () => {
  const db = new EdenDatabase(':memory:', 'local')
  const sessions = new SessionRepository(db, 'local')
  const inputs = new InputRepository(db, sessions.events)
  const metadata = { companion: { actors: [] }, environment: 'initial' }
  try {
    for (const change of [{ environment: 'changed' }, { job: { kind: 'test' } }, { attachments: [{}] },
      { sourceChannel: 'qq' }, { sourceChannel: 'core_call' }, { inputContext: {} }, {}]) {
      const id = sessions.create('separate').id
      const first = inputs.enqueue(id, 'first', 'a', metadata)
      const second = inputs.enqueue(id, 'second', 'b', { ...metadata, ...change })
      if (!Object.keys(change).length) db.connection.prepare('UPDATE inputs SET created_at=created_at+2000 WHERE id=?').run(second.inputId)
      assert.equal(inputs.claim(id, undefined, true)?.id, first.inputId)
      assert.equal(inputs.claim(id, undefined, true)?.id, second.inputId)
    }
  } finally { db.close() }
})

test('batch claim rolls back all fragments on storage failure and preserves idempotency', () => {
  const db = new EdenDatabase(':memory:', 'local')
  const sessions = new SessionRepository(db, 'local')
  const id = sessions.create('batch').id
  const inputs = new InputRepository(db, sessions.events)
  const metadata = { companion: { actors: [] } }
  try {
    const first = inputs.enqueue(id, 'first', 'a', metadata)
    const second = inputs.enqueue(id, 'second', 'b', metadata)
    const published: string[] = []
    sessions.events.subscribe(event => published.push(event.kind))
    db.connection.exec("CREATE TRIGGER fail_batch BEFORE INSERT ON events WHEN NEW.kind='turn.completed' BEGIN SELECT RAISE(ABORT, 'disk simulation'); END")
    assert.throws(() => inputs.claim(id, undefined, true), /disk simulation/)
    assert.equal(inputs.queuedMessages(id).length, 2)
    assert.deepEqual(published, [])
    db.connection.exec('DROP TRIGGER fail_batch')
    const claimed = inputs.claim(id, undefined, true)
    assert.equal(claimed?.id, second.inputId)
    assert.deepEqual(claimed?.batchPrefix, ['first'])
    assert.equal(inputs.enqueue(id, 'first', 'a', metadata).inputId, first.inputId)
    assert.deepEqual(published, ['turn.started', 'agent.message_end', 'turn.completed', 'turn.started'])
  } finally { db.close() }
})
