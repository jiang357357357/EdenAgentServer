import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { SessionRepository, SessionService } from '../src/modules/sessions/index.ts'
import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'
import { SignalRepository } from '../src/modules/sessions/input/signal-repository.ts'

for (const kind of ['steer', 'follow_up'] as const) {
  test(`${kind} persists before injection and records consumption during the active turn`, async () => {
    const database = new EdenDatabase(':memory:', 'local')
    const repository = new SessionRepository(database, 'local')
    const model = await recordedModel([{ tool: 'wait', input: {} }, { text: 'Tool done' }, { text: 'Follow-up done' }])
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { entered = resolve })
    const sessions = new SessionService(repository, model.config, () => [{ name: 'wait', description: 'Wait', revision: '1', parameters: { type: 'object' },
      async execute() { entered(); await blocked; return null } }])
    try {
      const session = repository.create('Signals')
      sessions.start(session.id, 'First input')
      await started
      const accepted = await sessions.inject(session.id, 'Injected request', kind)
      assert.equal(database.connection.prepare('SELECT state FROM input_signals WHERE id=?').get(accepted.inputId)?.state, 'injected')
      release()
      await sessions.waitForIdle(session.id)
      assert.equal(database.connection.prepare('SELECT state FROM input_signals WHERE id=?').get(accepted.inputId)?.state, 'consumed')
      assert.match(JSON.stringify(model.requests.at(-1)), /Injected request/)
      assert.equal(model.requests.length, kind === 'steer' ? 2 : 3)
      const events = repository.events.list(session.id, '0', 1000)
      const acceptedSeq = Number(events.find(event => event.kind === 'input.signal.accepted')?.seq)
      const consumedSeq = Number(events.find(event => event.kind === 'input.signal.consumed')?.seq)
      assert.ok(acceptedSeq < consumedSeq)
    } finally { release(); await sessions.close(); await model.close(); database.close() }
  })
}

test('steer targets one running turn, identifies repeat submissions and replaces an unfinished sampling request', { timeout: 15_000 }, async () => {
  const database = new EdenDatabase(':memory:', 'local')
  const repository = new SessionRepository(database, 'local')
  const model = await recordedModel([{ wait: true, tool: 'stale' }, { text: 'Changed direction' }])
  let staleCalls = 0
  const sessions = new SessionService(repository, model.config, () => [{ name: 'stale', description: 'Unexpected call', revision: '1',
    parameters: { type: 'object' }, async execute() { staleCalls++; return null } }])
  try {
    const session = repository.create('Steering')
    const original = sessions.start(session.id, 'Same words')
    for (let attempt = 0; attempt < 200 && model.requests.length === 0; attempt++) await delay(10)
    assert.equal(model.requests.length, 1)
    await assert.rejects(sessions.inject(session.id, 'Wrong turn', 'steer', { expectedTurnId: randomUUID() }), /目标回合/)
    const clientUserMessageId = randomUUID()
    const target = { expectedTurnId: original.turnId, clientUserMessageId }
    const accepted = await sessions.inject(session.id, 'Same words', 'steer', target)
    assert.equal(accepted.inputId, clientUserMessageId)
    assert.deepEqual(await sessions.inject(session.id, 'Same words', 'steer', target), accepted)
    await sessions.waitForIdle(session.id)
    assert.equal(model.requests.length, 2)
    assert.equal(staleCalls, 0)
    const userMessages = model.requests[1]?.messages as Array<{ role: string; content: unknown }>
    assert.equal(userMessages.filter(message => message.role === 'user' && JSON.stringify(message.content).includes('Same words')).length, 2)
    const events = repository.events.list(session.id, '0', 1000)
    assert.ok(events.some(event => event.kind === 'agent.message_end' && JSON.stringify(event.payload).includes(`signal:${clientUserMessageId}`)))
    await assert.rejects(sessions.inject(session.id, 'Ended', 'steer', target), /消息 ID/)
    assert.equal(database.connection.prepare('SELECT COUNT(*) AS count FROM inputs').get()?.count, 1)
  } finally { model.releaseWaiting(); await sessions.close(); await model.close(); database.close() }
})

test('restart interrupts outstanding signals and holds future inputs behind an uncertain turn across repeated recovery', async () => {
  const database = new EdenDatabase(':memory:', 'local')
  const repository = new SessionRepository(database, 'local')
  const session = repository.create('Crash')
  const inputs = new InputRepository(database, repository.events)
  const signals = new SignalRepository(database, repository.events)
  inputs.enqueue(session.id, 'Running', 'one')
  const running = inputs.claim(session.id)!
  inputs.enqueue(session.id, 'Later', 'two')
  const signalId = signals.create(session.id, running.turnId, 'steer', 'Uncertain')
  signals.setState(signalId, running.turnId, 'injected')
  const first = new SessionService(repository, undefined)
  await first.close()
  const second = new SessionService(repository, undefined)
  try {
    assert.equal(database.connection.prepare('SELECT state FROM input_signals WHERE id=?').get(signalId)?.state, 'interrupted')
    assert.deepEqual(inputs.pendingSessions(), [])
    assert.equal(database.connection.prepare("SELECT state FROM inputs WHERE idempotency_key='two'").get()?.state, 'held')
  } finally { await second.close(); database.close() }
})

test('unstarted queued input keeps its original environment while restart holds it for explicit review', async () => {
  const database = new EdenDatabase(':memory:', 'local')
  const repository = new SessionRepository(database, 'local')
  const session = repository.create('Pending')
  const inputs = new InputRepository(database, repository.events)
  const queued = inputs.enqueue(session.id, 'Saved input', 'one', { environment: { timezone: 'UTC' }, participants: [] })
  repository.setMetadata(session.id, [], { timezone: 'Asia/Shanghai' })
  const model = await recordedModel([{ text: 'Recovered queued input' }])
  const sessions = new SessionService(repository, model.config)
  try {
    sessions.resumePending()
    await sessions.waitForIdle(session.id)
    assert.equal(model.requests.length, 0)
    const held = database.connection.prepare('SELECT state,metadata_json FROM inputs WHERE id=?').get(queued.inputId)!
    assert.equal(held.state, 'held')
    assert.equal(JSON.parse(String(held.metadata_json)).environment.timezone, 'UTC')
  } finally { await sessions.close(); await model.close(); database.close() }
})
