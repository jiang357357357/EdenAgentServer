import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { rpcMethods } from '@eden/api'
import { SessionRepository } from '../src/modules/sessions/index.ts'
import { InputRepository } from '../src/modules/sessions/input/input-repository.ts'
import { CompanionTurnCoordinator, DirectorRunRepository } from '../src/modules/director/index.ts'
import { sessionRoutes } from '../src/transport/rpc/session.routes.ts'

test('group round RPC scopes history and includes silent members and decision usage without private fields', async () => {
  const db = new EdenDatabase(':memory:', 'mon')
  const repository = new SessionRepository(db, 'mon')
  const inputs = new InputRepository(db, repository.events)
  const id = repository.create('A').id
  const other = repository.create('B').id
  const coordinator = new CompanionTurnCoordinator(repository, new DirectorRunRepository(repository), undefined, undefined, () => 0.5)
  const route = sessionRoutes({ repository } as never)['session.group_round']!
  const read = async (number?: number) => rpcMethods['session.group_round'].result.parse(await route(number ? { sessionId: id, number } : { sessionId: id }))
  const first = await recordedModel([{text:'reply。'}, {text:'Hello'}])
  const second = await recordedModel([{text:'wait'}])
  const participants = ['A','B'].map((actorName,actorId) => ({actorName,actorId,signature:'PRIVATE_SIGNATURE'}))
  const begin = () => {
    inputs.enqueue(id, 'hello', randomUUID(), { participants, companion: { actors: participants.map(p => ({
      actorId: p.actorId, model: { id: 'test', baseUrl: 'PRIVATE_ENDPOINT', contextWindow: 8192 },
    })) } })
    return inputs.claim(id)!
  }
  try {
    assert.equal(await read(), null)
    const old = begin()
    repository.events.append(id, old.turnId, 'companion.participation.result', {actorId:1,decision:'wait'})
    inputs.finish(old)
    const input = begin()
    const execution = coordinator.execute({ input, participants, actorModels: new Map([['0',first.config],['1',second.config]]),
      tools: () => [], signal: AbortSignal.timeout(60000) })
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.equal((await read())?.state, 'running')
    await execution
    inputs.finish(input)
    const current = (await read())!
    assert.equal(current.total, 2)
    assert.equal(current.state, 'completed')
    assert.equal(current.members[0]?.limit, 8192)
    assert.doesNotMatch(JSON.stringify(current), /PRIVATE_/)
    const decision = current.events.find(e => e.kind === 'decision')!
    assert.equal(decision.raw, 'reply。')
    assert.equal(decision.fallback, true)
    assert.ok(decision.usage)
    assert.ok(current.events.some(e => e.kind === 'usage' && e.usage))
    assert.equal(current.events.filter(e => e.kind === 'finished').length, 1)
    assert.equal(current.events.at(-1)?.decision, 'wait')
    assert.equal((await read(1))?.id, old.turnId)
    assert.equal(await read(3), null)
    assert.equal(await route({ sessionId: other }), null)
    await assert.rejects(async () => route({sessionId: randomUUID()}))
  } finally { await coordinator.close(); await first.close(); await second.close(); db.close() }
})
