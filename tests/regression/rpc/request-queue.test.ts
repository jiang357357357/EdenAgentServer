import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { RpcRequestQueue } from '../../../src/transport/websocket/request-queue.ts'

type Reply = { id: number; result: unknown; error: { code: number; message: string } | null }

function fixture() {
  const connection = new AbortController()
  const sent: Reply[] = []
  const activity = { requests: 0 }, capacity = { active: 0 }
  const queue = new RpcRequestQueue({
    signal: connection.signal, activity, capacity,
    send: response => sent.push(response as Reply), delivered: () => {},
    failed: () => assert.fail('The connection should stay open'),
  })
  const request = (id: number, method: string) => ({ jsonrpc: '2.0' as const, id, method, params: {} })
  return { connection, sent, activity, capacity, queue, request }
}

test('an execution timeout keeps recovery available and tracks the underlying work until it settles', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const { queue, request, sent, activity, capacity } = fixture()
  let finish!: () => void
  let signal: AbortSignal | undefined
  queue.enqueue(request(1, 'session.close'), true, current => {
    signal = current
    return new Promise(resolve => { finish = () => resolve({ id: 1, result: 'late', error: null }) })
  })
  await setImmediate()
  context.mock.timers.tick(30_000)
  await setImmediate()
  assert.equal(signal?.aborted, true)
  assert.equal(sent[0]?.error?.code, -32008)
  assert.equal(activity.requests, 1)
  assert.equal(capacity.active, 1)

  queue.enqueue(request(2, 'session.rename'), true, async () => assert.fail('A serial mutation cannot overtake unfinished work'))
  queue.enqueue(request(3, 'ping'), true, async () => ({ id: 3, result: 'pong', error: null }))
  await setImmediate()
  assert.equal(sent.find(item => item.id === 2)?.error?.code, -32029)
  assert.equal(sent.find(item => item.id === 3)?.result, 'pong')
  finish()
  await setImmediate()
  assert.equal(sent.filter(item => item.id === 1).length, 1)
  assert.equal(activity.requests, 0)
  queue.enqueue(request(4, 'session.rename'), true, async () => ({ id: 4, result: 'renamed', error: null }))
  await setImmediate()
  assert.equal(sent.find(item => item.id === 4)?.result, 'renamed')
})

test('overload rejects one ordinary request and preserves space for cancellation', async () => {
  const { queue, request, sent, connection } = fixture()
  let finish!: () => void
  const work = new Promise<undefined>(resolve => { finish = () => resolve(undefined) })
  for (let id = 1; id <= 64; id++) queue.enqueue(request(id, 'session.rename'), true, () => work)
  queue.enqueue(request(65, 'session.rename'), true, async () => assert.fail('Overflow must not execute'))
  queue.enqueue(request(66, 'turn.cancel'), true, async () => ({ id: 66, result: 'cancelled', error: null }))
  await setImmediate()
  assert.equal(sent.find(item => item.id === 65)?.error?.code, -32029)
  assert.equal(sent.find(item => item.id === 66)?.result, 'cancelled')
  connection.abort()
  finish()
  await setImmediate()
})

test('a request whose queue deadline expires never starts after the previous request completes', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const { queue, request, sent } = fixture()
  let finish!: () => void
  queue.enqueue(request(1, 'plugin.install'), true, () => new Promise(resolve => { finish = () => resolve(undefined) }))
  queue.enqueue(request(2, 'session.rename'), true, async () => assert.fail('Expired queued work must not execute'))
  await setImmediate()
  context.mock.timers.tick(30_000)
  await setImmediate()
  assert.match(sent.find(item => item.id === 2)?.error?.message ?? '', /request was not started/)
  finish()
  await setImmediate()
  assert.equal(sent.filter(item => item.id === 2).length, 1)
})
