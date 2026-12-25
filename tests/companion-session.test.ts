import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import path from 'node:path'
import os from 'node:os'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { createServices } from '../src/bootstrap/services.ts'
import { loadConfig } from '../src/bootstrap/config.ts'
import { sessionRoutes } from '../src/transport/rpc/session.routes.ts'
import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'
import { CompanionSessionExtension } from '../src/modules/director/index.ts'
import { accountKey, withAccount } from '../src/modules/accounts/index.ts'

async function fixture(wait = false) {
  const first = await recordedModel([wait ? { wait: true } : { text: 'First reply' }])
  const second = await recordedModel([{ text: 'Second reply' }])
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-companion-session-'))
  const db = new EdenDatabase(':memory:', 'mon')
  const services = createServices(db, loadConfig({ EDEN_AGENT_RUNTIME_ORIGIN: 'mon', EDEN_AGENT_DATA_ROOT: root }))
  const coreBaseUrl = 'http://127.0.0.1:1', userId = 'companion-test-account'
  const account = { coreBaseUrl, userId, key: accountKey(coreBaseUrl, userId) }
  const session = withAccount(account, () => services.repository.create('Production multi-actor', [{ actorId: 1, actorName: '甲' }, { actorId: 2, actorName: '乙' }]))
  const bindings = [{ actorId: 1, characterId: 1, main: { model: first.config, entityId: 1, label: 'First' } },
    { actorId: 2, characterId: 2, main: { model: second.config, entityId: 2, label: 'Second' } }]
  services.models.bindActors(session.id, bindings)
  return { first, second, db, services, session, bindings, routes: sessionRoutes(services.sessions),
    async close() {
      await Promise.all([services.sessions.close(), services.companion.close(), services.mon.close(), services.plugins.close()])
      db.close(); await Promise.all([first.close(), second.close()]); await rm(root, { recursive: true, force: true })
    } }
}

test('production session routes durably enqueue a multi-actor turn and deduplicate repeated submission', async () => {
  const setup = await fixture()
  try {
    const params = { sessionId: setup.session.id, text: '大家分别回答', idempotencyKey: 'once' }
    const one = await setup.routes['turn.start']!(params)
    const two = await setup.routes['turn.start']!(params)
    assert.equal((two as { inputId: string }).inputId, (one as { inputId: string }).inputId)
    assert.equal((two as { turnId: string }).turnId, (one as { turnId: string }).turnId)
    assert.equal(setup.db.connection.prepare('SELECT COUNT(*) AS count FROM inputs').get()?.count, 1)
    await setup.services.sessions.waitForIdle(setup.session.id)
    assert.equal(setup.services.sessions.faultCount(), 0)
    assert.equal(setup.first.requests.length, 1)
    assert.equal(setup.second.requests.length, 1)
    assert.equal(setup.services.directors.list(setup.session.id)[0]?.status, 'completed')
    assert.equal(setup.db.connection.prepare('SELECT state FROM inputs').get()?.state, 'completed')
    assert.equal(setup.services.repository.events.messages(setup.session.id, undefined, 100).items.length, 3)
  } finally { await setup.close() }
})

test('production cancellation interrupts the actor queue without marking cancellation as storage failure', async () => {
  const setup = await fixture(true)
  try {
    await setup.routes['turn.start']!({ sessionId: setup.session.id, text: '甲，等一下' })
    const deadline = Date.now() + 20000
    while (setup.first.requests.length < 1 && Date.now() < deadline) await delay(10)
    assert.equal(setup.first.requests.length, 1)
    await setup.routes['turn.cancel']!({ sessionId: setup.session.id })
    await setup.services.sessions.waitForIdle(setup.session.id)
    assert.equal(setup.services.sessions.faultCount(), 0)
    assert.equal(setup.second.requests.length, 0)
    assert.equal(setup.db.connection.prepare('SELECT state FROM inputs').get()?.state, 'cancelled')
    assert.equal(setup.services.directors.list(setup.session.id)[0]?.status, 'failed')
  } finally { await setup.close() }
})

test('queued multi-actor input rejects a changed model before any director or actor network request', async () => {
  const setup = await fixture()
  try {
    const extension = new CompanionSessionExtension(setup.services.companion, setup.services.models, () => [])
    const companion = extension.snapshot(setup.session.id, setup.session.participants)!
    new InputRepository(setup.db, setup.services.repository.events).enqueue(setup.session.id, 'Saved', 'saved', {
      participants: setup.session.participants, companion,
    })
    setup.services.models.bindActors(setup.session.id, setup.bindings.map(binding => ({ ...binding,
      main: { ...binding.main, model: { ...binding.main.model, id: 'changed' } } })), setup.first.config)
    setup.services.sessions.resumePending()
    await setup.services.sessions.waitForIdle(setup.session.id)
    assert.equal(setup.first.requests.length + setup.second.requests.length, 0)
    assert.equal(setup.db.connection.prepare('SELECT state FROM inputs').get()?.state, 'interrupted')
    assert.equal(setup.services.sessions.faultCount(), 0)
  } finally { await setup.close() }
})


test('legacy director binding is ignored when a single actor is named', async () => {
  const setup = await fixture()
  const director = await recordedModel([{ text: '{"beats":[{"actorId":2}]}' }])
  try {
    setup.services.models.bindActors(setup.session.id, setup.bindings, director.config)
    setup.services.sessions.start(setup.session.id, '乙，你好')
    await setup.services.sessions.waitForIdle(setup.session.id)
    assert.equal(setup.services.sessions.faultCount(), 0)
    assert.equal(director.requests.length, 0)
    assert.equal(setup.first.requests.length, 0)
    assert.equal(setup.second.requests.length, 1)
    assert.equal(setup.services.directors.list(setup.session.id)[0]?.status, 'completed')
  } finally { await setup.close(); await director.close() }
})

test('queued turns tolerate legacy director-only configuration changes', async () => {
  const setup = await fixture()
  try {
    const extension = new CompanionSessionExtension(setup.services.companion, setup.services.models, () => [])
    const companion = extension.snapshot(setup.session.id, setup.session.participants)!
    new InputRepository(setup.db, setup.services.repository.events).enqueue(setup.session.id, '乙，你好', 'director-change', {
      participants: setup.session.participants, companion: { ...companion as Record<string, string>, director: null },
    })
    setup.services.models.bindActors(setup.session.id, setup.bindings, { ...setup.first.config, id: 'new-director' })
    setup.services.sessions.resumePending()
    await setup.services.sessions.waitForIdle(setup.session.id)
    assert.equal(setup.first.requests.length + setup.second.requests.length, 1)
    assert.equal(setup.db.connection.prepare('SELECT state FROM inputs').get()?.state, 'completed')
    assert.equal(setup.services.sessions.faultCount(), 0)
  } finally { await setup.close() }
})

test('rapid text fragments retain separate user records and share one addressed reply', async () => {
  const f = await fixture()
  try {
    const service = f.services.sessions, id = f.session.id
    const inputs = ['甲先别回答', '只请乙', '说一个颜色']
    const accepted = inputs.map((text, index) => service.start(id, text, 'fragment-' + index))
    await service.waitForIdle(id)
    assert.equal(service.faultCount(), 0)
    assert.equal(f.first.requests.length, 0)
    assert.equal(f.second.requests.length, 1)
    const messages = f.services.repository.events.messages(id, undefined, 100).items
    assert.equal(messages.length, 4)
    for (const [i, text] of inputs.entries()) {
      assert.ok(JSON.stringify(messages[i]!.payload).includes(accepted[i]!.inputId))
      assert.ok(JSON.stringify(f.second.requests[0]).includes(text))
    }
    assert.equal(f.db.connection.prepare("SELECT COUNT(*) AS n FROM inputs WHERE state='completed'").get()?.n, 3)
    assert.equal(f.services.directors.list(id).length, 1)
  } finally { await f.close() }
})

test('silence makes no inference request, and a cancelled burst stays cancelled', async () => {
  const f = await fixture()
  try {
    const service = f.services.sessions, id = f.session.id
    service.start(id, '这条消息请保持安静，谁都不用回复。')
    await service.waitForIdle(id)
    assert.equal(f.services.repository.events.messages(id, undefined, 100).items.length, 1)
    service.start(id, '甲，你好')
    await delay(50)
    await service.cancel(id)
    await service.waitForIdle(id)
    assert.equal(f.db.connection.prepare("SELECT COUNT(*) AS n FROM inputs WHERE state='cancelled'").get()?.n, 1)
    assert.equal(f.first.requests.length + f.second.requests.length, 0)
  } finally { await f.close() }
})
