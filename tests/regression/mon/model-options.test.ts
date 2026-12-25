import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { EdenDatabase } from '@eden/store'
import { ModelService } from '../../../src/modules/models/index.ts'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import { MonBindingService } from '../../../src/modules/mon/index.ts'
import { accountKey, withAccount } from '../../../src/modules/accounts/index.ts'
import { modelRoutes } from '../../../src/transport/rpc/model.routes.ts'
import { requestScheduling } from '../../../src/transport/websocket/session-channel.ts'

test('only read-only model requests can bypass the serial WebSocket queue', () => {
  for (const method of ['model.select', 'model.catalog', 'model.options', 'model.read']) {
    assert.equal(requestScheduling({ method }, true).independent, ['model.options', 'model.read'].includes(method))
    assert.equal(requestScheduling({ method }, false).independent, false)
  }
})

test('projected menu, selection and multi-actor binding use scoped reads without leaking credentials', async t => {
  let selected = 1
  const entities = [1, 2].map(id => ({ id, ai_name: `Model ${id}`, ai_model: `fixture-${id}`, vendor: 'custom',
    default_params: { reasoning_effort: 'medium', reasoning_levels: ['off','low','medium','high','max'] },
    status: 'active', is_multimodal: id === 1, updated_at: 'first' }))
  const calls: string[] = []
  const core = createServer(async (req, res) => {
    const path = req.url!, projection = req.headers['x-eden-projection']
    calls.push(`${req.method} ${path} ${projection ?? ''}`.trim())
    const id = Number(path.split('/').filter(Boolean).at(-1)) || 1
    res.setHeader('content-type', 'application/json')
    if (path === '/api/users/me/profile/') return res.end(JSON.stringify({ id: req.headers.authorization === 'Token wrong' ? 999 : 123 }))
    if (req.method === 'PATCH') {
      let data = ''
      for await (const chunk of req) data += chunk.toString()
      selected = JSON.parse(data).ai_talk_entity_id
      if (selected === 1) entities[0]!.updated_at = 'edited-during-selection'
      return res.end('{}')
    }
    if (path.startsWith('/api/agent/characters/')) return res.end(JSON.stringify({ id,
      character: { id, name: `Actor ${id}`, ai_talk_entity_id: selected, vision_ai_entity_id: 1 },
      ...(projection === 'model-catalog' ? { model_catalog: { settings: {}, vendors: {}, entities } } : {}) }))
    if (path.startsWith('/api/ai/entities/')) return res.end(JSON.stringify({ ...entities[id - 1],
      api_key: 'private-fixture', api_endpoint: 'https://example.invalid/v1' }))
    res.writeHead(404).end()
  })
  core.listen(0, '127.0.0.1')
  await once(core, 'listening')
  const address = core.address()
  assert.ok(address && typeof address !== 'string')
  const coreBaseUrl = `http://127.0.0.1:${address.port}`, params = { coreBaseUrl, coreToken: 'fixture-token' }
  const account = { coreBaseUrl, userId: '123', key: accountKey(coreBaseUrl, '123') }
  const db = new EdenDatabase(':memory:', 'mon'), repository = new SessionRepository(db, 'mon')
  const models = new ModelService('mon'), sessions = new SessionService(repository, id => models.resolve(id))
  const mon = new MonBindingService(models, sessions, undefined, account)
  const routes = modelRoutes(models, sessions, mon)
  t.after(async () => {
    await mon.close(); await sessions.close(); db.close()
    core.closeAllConnections(); await new Promise<void>(resolve => core.close(() => resolve()))
  })
  await withAccount(account, async () => {
    await assert.rejects(Promise.resolve(routes['model.options']!({ ...params, coreToken: 'wrong' })), /another account/)
    assert.deepEqual(calls.splice(0), ['GET /api/users/me/profile/'])
    const menu = await routes['model.options']!(params)
    assert.deepEqual(calls.splice(0), ['GET /api/users/me/profile/', 'GET /api/agent/characters/current/ model-catalog'])
    assert.doesNotMatch(JSON.stringify(menu), /private-fixture|fixture-token|api_key/)
    assert.equal(models.read().available, false)
    const session = repository.create('Fixture', [{ actorId: 91, characterId: 1 }, { actorId: 92, characterId: 2 }])
    const scoped = { ...params, sessionId: session.id }
    const actors = await routes['model.options']!(scoped)
    assert.deepEqual([...calls].sort(), ['GET /api/agent/characters/1/ model-catalog', 'GET /api/agent/characters/2/ model', 'GET /api/users/me/profile/'])
    assert.deepEqual((actors as { actors: { main: { effort: unknown } }[] }).actors[0]!.main.effort, { base: 'medium', levels: ['off','low','medium','high','max'] })
    assert.equal(calls.filter(value => value.endsWith(' model-catalog')).length, 1)
    assert.equal(calls.filter(value => value.includes('/api/ai/entities/')).length, 0)
    assert.equal(models.resolveActor(session.id, 91), undefined)
    assert.equal(repository.events.list(session.id).some(event => event.kind === 'session.actor_models.bound'), false)
    assert.equal(db.connection.prepare('SELECT count(*) AS n FROM mon_connections').get()?.n, 0)
    calls.length = 0
    const bound = await routes['model.catalog']!(scoped)
    assert.deepEqual(actors, bound)
    assert.equal(calls.filter(value => value.includes('/api/ai/entities/')).length, 1)
    assert.equal(models.resolveActor(session.id, 91)?.main.model.id, 'fixture-1')
    calls.length = 0
    const saved = await routes['model.select']!({ ...params, aiEntityId: 2 }) as { current: { aiEntityId: number } }
    assert.equal(saved.current.aiEntityId, 2)
    assert.equal(calls.filter(value => value.includes('/profile/')).length, 1)
    assert.equal(calls.filter(value => value.startsWith('PATCH')).length, 1)
    assert.ok(calls.includes('PATCH /api/characters/1/ model'))
    assert.equal(calls.length, 6)
    assert.equal(calls.filter(value => value.includes('/api/ai/entities/2/')).length, 1)
    assert.doesNotMatch(JSON.stringify(saved), /private-fixture|fixture-token|api_key/)
    calls.length = 0
    await routes['model.select']!({ ...params, aiEntityId: 1 })
    assert.equal(calls.filter(value => value.includes('/api/ai/entities/1/')).length, 2)
    assert.doesNotMatch(JSON.stringify(mon.listOperations({ limit: 10 })), /private-fixture|fixture-token|api_key/)
  })
})
