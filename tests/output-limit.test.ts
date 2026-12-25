import assert from 'node:assert/strict'
import test from 'node:test'
import { outputLimitMessage } from '@eden/runtime-pi'
import { resolveCoreModel } from '../src/modules/mon/model-schema.ts'
import { runtimeStopReason } from '../src/modules/sessions/turn/single-turn-context.ts'
import { inputCompletion } from '../src/modules/sessions/input/input-completion.ts'

test('official DeepSeek Flash defaults respect explicit Core settings and custom endpoints', () => {
  const entity = { id: 1, vendor: 'deepseek', ai_model: 'deepseek-flash', status: 'active',
    api_key: 'fixture', api_endpoint: 'https://api.deepseek.com/v1' }
  const model = resolveCoreModel(entity).model
  assert.equal(model.contextWindow, 321_000)
  assert.equal(model.maxTokens, 107_000)
  const large = resolveCoreModel({ ...entity, default_params: { context_window: 1_000_000 } }).model
  assert.equal(large.contextWindow, 1_000_000)
  assert.equal(large.maxTokens, 256_000)
  const custom = resolveCoreModel({ ...entity, default_params: { context_window: 65536, max_tokens: 4096 } }).model
  assert.equal(custom.maxTokens, 4096)
  assert.equal(custom.contextWindow, 65536)
  assert.equal(resolveCoreModel({ ...entity, api_endpoint: 'https://example.test' }).model.maxTokens, 16384)
})

test('output limits reach the interrupted event for both provider and runtime outcomes', () => {
  for (const response of [{ stopReason: 'length' }, { stopReason: 'error', errorMessage: outputLimitMessage }]) {
    const end = inputCompletion(runtimeStopReason(response), false, false)
    assert.equal(end.event, 'input.interrupted')
    assert.equal(end.reason, outputLimitMessage)
  }
})
