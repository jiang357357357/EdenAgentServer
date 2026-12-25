import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { createRuntime } from '@eden/runtime-pi'
import { callbacks, recordedModel } from '@eden/runtime-pi/testing'
import { rpcMethods } from '@eden/api'
import { effortCapabilities, ModelService, ModelBindingRepository, ReasoningSettings } from '../src/modules/models/index.ts'
import { SessionRepository, SessionService } from '../src/modules/sessions/index.ts'
import { modelRoutes } from '../src/transport/rpc/model.routes.ts'


const levels = ['off','minimal','low','medium','high','xhigh','max'] as const
const config = { provider: 'custom', id: 'test', baseUrl: 'https://example.test', apiKey: 'hidden',
  maxTokens: 4096, contextWindow: 32768, reasoning: 'medium' as const, reasoningLevels: [...levels] }
const binding = { entityId: 10, label: 'Test', model: config }

test('per actor effort survives restart, binding switches and stale writes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'eden-effort-'))
  const file = path.join(root, 'test.db')
  let db = new EdenDatabase(file, 'mon')
  const create = () => new ModelService('mon', undefined, new ModelBindingRepository(db), undefined, undefined, undefined,
    new ReasoningSettings(db, id => new SessionRepository(db, 'mon').readMetadata(id).participants[0]))
  try {
    const actors = [1,2].map(actorId => ({ actorId, characterId: actorId, main: binding }))
    const { id } = new SessionRepository(db, 'mon').create('Group', actors.map(({ actorId, characterId }) => ({ actorId, characterId })))
    let models = create()
    models.bindActors(id, actors)
    const before = models.effort(id, 1)!
    assert.deepEqual(before.levels, levels)
    assert.ok(!JSON.stringify(before).includes('hidden'))
    models.effort(id, 1, { ...before, level: 'max' })
    assert.throws(() => models.effort(id, 1, { ...before, level: 'low' }))
    assert.equal(models.resolveActorModel(id, 2)?.reasoning, 'medium')
    db.close(); db = new EdenDatabase(file, 'mon'); models = create()
    assert.equal(models.resolveActorModel(id, 1)?.reasoning, 'max')
    models.bindActors(id, actors.map(a => ({ ...a, main: { ...binding, entityId: 11 } })))
    assert.equal(models.resolveActorModel(id, 1)?.reasoning, 'medium')
    models.bindActors(id, actors)
    assert.equal(models.resolveActorModel(id, 1)?.reasoning, 'max')
    models.effort(id, 1, { ...models.effort(id,1)!, level: null })
    assert.equal(models.resolveActorModel(id, 1)?.reasoning, 'medium')
  } finally { db.close(); await rm(root, { recursive:true, force:true }) }
})

test('session RPC rejects unsupported levels and isolates models', async () => {
  const db = new EdenDatabase(':memory:', 'local')
  const repo = new SessionRepository(db, 'local')
  const sessionId = repo.create('One').id, other = repo.create('Two').id
  const models = new ModelService('local', { ...config, id:'deepseek-flash', provider:'deepseek' },
    undefined, undefined, undefined, undefined, new ReasoningSettings(db, () => undefined))
  const sessions = new SessionService(repo, id => models.resolve(id), () => [])
  try {
    const routes = modelRoutes(models, sessions)
    const params = { sessionId, actorId:null }
    const info = rpcMethods['model.effort.read'].result.parse(await routes['model.effort.read']!(params))!
    assert.deepEqual(info.levels, ['off','low','high','max'])
    assert.equal(info.current, 'high')
    const change = (level: string) => routes['model.effort.set']!({ ...params, level, modelKey:info.modelKey, revision:null })
    await assert.rejects(async () => change('minimal'))
    await change('off')
    assert.equal(models.resolve(sessionId)?.reasoning, 'off')
    assert.equal(models.resolve(other)?.reasoning, 'medium')
    assert.equal(new ReasoningSettings(db, () => undefined).read(sessionId, { ...config, reasoningLevels:[] }), null)
  } finally { await sessions.close(); db.close() }
})

test('each rank reaches the actual OpenAI-compatible request', async () => {
  for (const reasoning of levels) {
    const f = await recordedModel([{ text: 'done' }])
    try {
      await createRuntime({ sessionId: 'rank', model: { ...f.config, reasoning, reasoningLevels: [...levels] },
        systemPrompt: '', tools: [], callbacks: callbacks().handlers }).prompt('hello')
      assert.equal(f.requests[0]!.reasoning_effort, reasoning === 'off' ? undefined : reasoning)
    } finally { await f.close() }
  }
})

test('OpenAI-compatible Astra is adjustable without defaults, with explicit profiles taking priority', () => {
  const model = { id: 'gpt-6.3-astra', provider: 'custom', baseUrl: 'https://ai.rwhub.net/v1' }
  assert.deepEqual(effortCapabilities(model)?.levels, levels)
  assert.deepEqual(effortCapabilities({ ...model, id: 'openai/gpt-6.3-astra', reasoning: 'off' })?.levels, levels)
  assert.equal(effortCapabilities({ ...model, id: 'gpt-4o' }), null)
  assert.equal(effortCapabilities({ ...model, reasoningLevels: [] }), null)
  assert.deepEqual(effortCapabilities({ ...model, reasoningLevels: ['low','high'] })?.levels, ['low','high'])
})
