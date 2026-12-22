import assert from 'node:assert/strict'
import test from 'node:test'
import { AGENT_BEHAVIOR_RULES, CHARACTER_EXPRESSION_RULES, SESSION_HOST_RULES } from '../../../src/model-prompts/session.ts'
import { ATTACHMENT_HISTORY_RULES } from '../../../src/model-prompts/runtime-context.ts'
import { actorSystemContent } from '../../../src/modules/actors/actor-prompt.ts'
import { historicalContextSources } from '../../../src/modules/sessions/context-sources.ts'
import { sessionPromptContent } from '../../../src/modules/sessions/turn/session-prompt.ts'

const actor = { characterId: 1, characterName: '测试角色' }

test('session and selected actor share behavior and expression rules once after identity', () => {
  const metadata = { participants: [actor], replyLengths: { '1': 'short' } }
  for (const context of [sessionPromptContent(metadata), actorSystemContent(actor, metadata)]) {
    assert.ok(context.prompt.startsWith('你是测试角色。\n\n' + AGENT_BEHAVIOR_RULES))
    const rules = context.sources.find(source => source.title === '系统规则')?.content
    assert.ok(typeof rules === 'string')
    for (const section of [AGENT_BEHAVIOR_RULES, CHARACTER_EXPRESSION_RULES, SESSION_HOST_RULES]) {
      assert.equal(context.prompt.split(section).length, 2)
      assert.ok(rules.includes(section))
    }
    assert.match(rules, /简短回答/)
    assert.ok(context.prompt.includes(rules))
  }
})

test('requests saved before shared behavior rules retain their original identity and host rules', () => {
  const header = [SESSION_HOST_RULES, ATTACHMENT_HISTORY_RULES].join('\n')
  const content = '你是测试角色。\n\n' + header + '\n' + JSON.stringify({ participants: [actor] })
  const result = historicalContextSources({ payload: { messages: [{ role: 'system', content }] } })
  assert.ok(result && typeof result === 'object' && !Array.isArray(result) && Array.isArray(result.contextSources))
  assert.deepEqual(result.contextSources.slice(0, 2), [
    { kind: 'character', title: '角色身份', content: '你是测试角色。' },
    { kind: 'system', title: '系统规则', content: header },
  ])
})
