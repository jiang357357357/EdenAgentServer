import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { recordedModel } from '@eden/runtime-pi/testing'
import { loadConfig } from '../../../src/bootstrap/config.ts'
import { openRuntime } from '../../../src/bootstrap/runtime-scope.ts'
import { skillRoutes } from '../../../src/transport/rpc/skill.routes.ts'

test('a live turn creates, checks and calls a new project tool and loads the independent guide', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-authoring-host-'))
  const workspace = path.join(root, 'work')
  const tool = { name: 'calculate_profit', description: '计算利润', code: 'return { profit: input.sales - input.cost }',
    parameters: { type: 'object', properties: { sales: { type: 'number' }, cost: { type: 'number' } },
      required: ['sales', 'cost'], additionalProperties: false },
    tests: [{ input: { sales: 12, cost: 7 }, expected: { profit: 5 } }] }
  const steps = [
    { tool: 'load_tools', input: { tools: [{ id: 'builtin:create_skill' }, { id: 'builtin:create_tool' }] } },
    { tool: 'create_skill', input: { name: 'profit-guide', description: '利润流程', content: '先核对成本，再用 calculate_profit 核算。' } },
    { tool: 'create_tool', input: tool },
    { tool: 'load_tools', input: { tools: [{ id: 'custom:calculate_profit' }] } },
    { tool: 'test_tool', input: { name: tool.name } },
    { tool: 'load_skill', input: { name: 'profit-guide' } },
    { tool: tool.name, input: { sales: 100, cost: 63 } },
  ]
  const model = await recordedModel([...steps, { text: '完成' }])
  let runtime: Awaited<ReturnType<typeof openRuntime>> | undefined
  t.after(async () => {
    try { await runtime?.close() }
    finally { await model.close(); await rm(root, { recursive: true, force: true }) }
  })
  await mkdir(workspace)
  const config = { ...loadConfig({ EDEN_AGENT_DATA_ROOT: path.join(root, 'data') }, root), model: { ...model.config, contextWindow: 128000 } }
  runtime = await openRuntime(config)
  const { sessions, skills, repository, permissions, workspace: work } = runtime.services
  await skills.start()
  permissions.setMode('takeover')
  const sessionId = repository.create('测试创建能力').id
  work.forSession(sessionId).switch(workspace)
  sessions.start(sessionId, '创建利润流程和工具并测试。')
  await sessions.waitForIdle(sessionId)
  const calls = runtime.database.connection.prepare('SELECT tool_name,state FROM tool_operations WHERE session_id=? ORDER BY rowid').all(sessionId)
  const messages = (model.requests.at(-1)?.messages ?? []) as { role: string; content: unknown }[]
  const replies = messages.filter(item => item.role === 'tool').map(item => JSON.stringify(item.content))
  assert.deepEqual(calls.map(row => [row.tool_name, row.state]), steps.map(step => [step.tool, 'completed']), replies.join('\n').slice(-2000))
  assert.match(replies.at(-1)!, /profit.*37/)
  assert.doesNotMatch(replies.at(-1)!, /skill|revision/)
  assert.ok((model.requests.at(-1)!.tools as { function: { name: string } }[]).some(item => item.function.name === tool.name))
  assert.equal(sessions.toolCatalog(sessionId).find(item => item.name === tool.name)?.source, 'custom')
  assert.doesNotMatch(replies.join(''), /workspaceRoot|contentHash|previewId/)
  const routes = skillRoutes(skills, work)
  const items = await routes['skill.list']!({ sessionId }) as { name: string; scope: string; standalone?: boolean; tools: string[] }[]
  assert.equal(items.find(item => item.name === tool.name)?.standalone, true)
  assert.equal(items.find(item => item.name === 'profit-guide')?.scope, 'project')
  assert.deepEqual(items.find(item => item.name === 'profit-guide')?.tools, [])
  const other = repository.create('另一个会话').id
  const registered = (id: string) => sessions.toolCatalog(id).some(item => item.name === tool.name)
  assert.equal(registered(other), false)
  work.forSession(other).switch(workspace)
  assert.equal(registered(other), true)
  await routes['skill.enable']!({ sessionId, name: tool.name, enabled: false })
  assert.equal(registered(other), false)
  await routes['skill.enable']!({ sessionId, name: tool.name, enabled: true })
  assert.equal(registered(other), true)
  await runtime.close()
  runtime = undefined
  runtime = await openRuntime(config)
  const reopened = runtime.services
  await reopened.skills.start()
  assert.equal(reopened.sessions.toolCatalog(sessionId).find(item => item.name === tool.name)?.source, 'custom')
  const freshRoutes = skillRoutes(reopened.skills, reopened.workspace)
  await freshRoutes['skill.uninstall']!({ sessionId, name: tool.name })
  assert.equal(reopened.sessions.toolCatalog(sessionId).some(item => item.name === tool.name), false)
})
