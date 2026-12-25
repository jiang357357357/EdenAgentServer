import assert from 'node:assert/strict'
import test from 'node:test'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'

test('provider deltas reach timing snapshots, ordinary replies never report hidden reasoning', async () => {
  const db = new EdenDatabase(':memory:', 'local')
  const repo = new SessionRepository(db, 'local')
  const model = await recordedModel([{ thinking: 'private', text: 'first' }, { text: 'second' }])
  const service = new SessionService(repo, () => model.config, () => [])
  try {
    const { id } = repo.create('Stream timing')
    for (const prompt of ['first', 'second']) {
      service.start(id, prompt)
      await service.waitForIdle(id, AbortSignal.timeout(30000))
      const snapshot = repo.replyTimer(id)
      assert.equal(snapshot.turn?.outcome, 'completed')
      assert.ok(snapshot.breakdown?.stages?.waiting)
      assert.ok(snapshot.breakdown.stages.output)
      assert.equal(Boolean(snapshot.breakdown.stages.thinking), prompt === 'first')
      assert.doesNotMatch(JSON.stringify(snapshot), /private/)
    }
  } finally { await service.close(); await model.close(); db.close() }
})
