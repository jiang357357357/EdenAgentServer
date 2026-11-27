import assert from 'node:assert/strict'
import { setImmediate } from 'node:timers/promises'
import { test } from 'node:test'
import { SharedSuspension } from '../../../src/modules/shared-workspace/suspension.ts'

test('shared workspace reports a stalled suspension and resumes after the original sync drains', async context => {
  context.mock.timers.enable({ apis: ['setTimeout'] })
  const suspension = new SharedSuspension()
  let finish!: () => void
  const work = new Promise<void>(resolve => { finish = resolve })
  const task = suspension.start(() => work)
  const rejected = assert.rejects(suspension.wait(), /上一轮同步/)
  await setImmediate()
  context.mock.timers.tick(15_000)
  await rejected
  assert.strictEqual(suspension.complete(), task)
  assert.strictEqual(suspension.start(async () => assert.fail('Must not suspend the same client twice')), task)
  await assert.rejects(suspension.wait(), /上一轮同步/)
  finish()
  await task
  await suspension.wait()
})
