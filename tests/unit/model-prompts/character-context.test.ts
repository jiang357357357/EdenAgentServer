import test from 'node:test'
import assert from 'node:assert/strict'
import { characterContext, characterIdentity } from '../../../src/model-prompts/character-identity.ts'

test('character context removes exact summary duplicates and retains unique or conflicting details without editing the card', () => {
  const character = { name: '角色', system_prompt: '角色身份', personality: '开朗、天真',
    setting_summary: { name: '角色', personality: '开朗、天真', background: '仅摘要提供的背景', note: '摘要版本' }, note: '详情版本' }
  const participant = { assistantId: 3, profile: { character } }, original = structuredClone(participant)
  const actual = characterContext(participant) as typeof participant
  assert.deepEqual(actual.profile.character.setting_summary, { background: '仅摘要提供的背景', note: '摘要版本' })
  assert.equal(JSON.stringify(actual).split('开朗、天真').length - 1, 1)
  assert.ok(!JSON.stringify(actual).includes('角色身份'))
  assert.equal(characterIdentity(participant), '角色身份')
  assert.deepEqual(participant, original)
})

test('fully duplicated summaries disappear and nested summaries retain only their distinct fields', () => {
  assert.deepEqual(characterContext({ character: { name: 'A', setting_summary: { name: 'A' } } }), { character: { name: 'A' } })
  assert.deepEqual(characterContext({ character: { traits: { happy: true, level: 1 },
    settingSummary: { traits: { happy: true, level: 2, unique: 'yes' } } } }),
  { character: { traits: { happy: true, level: 1 }, settingSummary: { traits: { level: 2, unique: 'yes' } } } })
})

test('unmatched summaries, arrays, nulls and empty role data preserve their meaning', () => {
  for (const summary of ['简要介绍', ['A'], null, { extra: [1, 2], optional: null }]) {
    const value = { character: { name: 'A', setting_summary: summary } }
    assert.deepEqual(characterContext(value), value)
  }
  assert.deepEqual(characterContext({}), {})
})
