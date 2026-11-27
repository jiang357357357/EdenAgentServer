import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { WorkspaceMutationQueue } from '../src/modules/workspace/mutation-queue.ts'

test('workspace effects stay serialized when a queued operation is cancelled', async () => {
  const queue = new WorkspaceMutationQueue()
  const live = new AbortController()
  const cancelled = new AbortController()
  let release!: () => void
  let started!: () => void
  const blocked = new Promise<void>(resolve => { release = resolve })
  const entered = new Promise<void>(resolve => { started = resolve })
  const seen: string[] = []
  const first = queue.run(live.signal, async () => { seen.push('first'); started(); await blocked; seen.push('first end') })
  await entered
  const second = queue.run(cancelled.signal, async () => { seen.push('cancelled must not run') })
  const rejected = assert.rejects(second, /cancelled/)
  const third = queue.run(live.signal, async () => { seen.push('third') })
  cancelled.abort()
  await rejected
  assert.deepEqual(seen, ['first'])
  release()
  await Promise.all([first, third])
  assert.deepEqual(seen, ['first', 'first end', 'third'])
})

test('a workspace write that expires in the queue never starts later', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const queue = new WorkspaceMutationQueue()
  const signal = new AbortController().signal
  let finish!: () => void
  const first = queue.run(signal, () => new Promise<void>(resolve => { finish = resolve }))
  const second = queue.run(signal, async () => assert.fail('Expired write must not run'))
  const rejected = assert.rejects(second, /写入超时/)
  await setImmediate()
  context.mock.timers.tick(30_000)
  await rejected
  finish()
  await first
  await queue.run(signal, async () => {})
})
