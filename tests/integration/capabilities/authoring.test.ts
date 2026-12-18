import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { EdenDatabase } from '@eden/store'
import type { SessionSourceChannel } from '@eden/api'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { SkillRepository, SkillService, skillTools } from '../../../src/modules/skills/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { SessionCapabilities } from '../../../src/modules/capabilities/index.ts'
import { WorkspaceRepository } from '../../../src/modules/workspace/index.ts'
import { SessionOwnership, withAccount, accountKey } from '../../../src/modules/accounts/index.ts'

const example = { name: 'add_one', description: '加一', parameters: { type: 'object', properties: { n: { type: 'number' } },
  required: ['n'], additionalProperties: false }, code: 'return input.n + 1', tests: [{ input: { n: 1 }, expected: 2 }] }
const guide = { name: 'guide', description: '操作说明', content: '先核对数字。' }
const updated = { ...example, code: 'return input.n + 2', tests: [{ input: { n: 1 }, expected: 3 }] }

async function fixture(t: TestContext) {
  const database = new EdenDatabase(':memory:', 'local'), sessions = new SessionRepository(database, 'local')
  const permissions = new PermissionService(database, sessions.events)
  const skills = new SkillService(new SkillRepository(database))
  permissions.setMode('takeover')
  t.after(async () => { await skills.close(); database.close() })
  await skills.start()
  const sessionId = sessions.create('自建能力').id
  function client(id = sessionId, owner = 'role-A', channel: SessionSourceChannel = 'app', profile = 'user_chat') {
    const scope = { sessionId: id, profile, owner, sourceChannel: channel, workspaceRoot: '' }
    const service = skills.forWorkspace(() => '', id)
    const capabilities: SessionCapabilities = new SessionCapabilities(database, sessions.events, service.repository, () => scope,
      current => skillTools(service, permissions, id, randomUUID(), current, () => capabilities.skillCapabilities(skills.codeToolsAvailable)))
    const call = async (name: string, input: Record<string, unknown>) => {
      const tool = capabilities.registeredTools().find(item => item.name === name)
      if (!tool) throw new Error('Tool unavailable ' + name)
      const resolved = tool.resolveCall!(input)
      return resolved.tool.execute(resolved.input, { callId: randomUUID(), signal: new AbortController().signal, assertCurrent: resolved.tool.assertCurrent! })
    }
    return { call, repository: service.repository.forAudience(scope),
      has: (name: string) => Boolean(capabilities.registry().lookup(name)),
      manage: (action: string, name?: string) => call('manage_capabilities', { action, name }) }
  }
  async function pending() {
    for (let i = 0; i < 200; i++) {
      const item = permissions.list().find(request => request.state === 'pending')
      if (item) return item
      await wait(10)
    }
    throw new Error('No permission request')
  }
  return { database, permissions, sessionId, skills, sessions, client, pending, ...client() }
}

test('standalone tool stays out of skill discovery, failed updates are atomic, valid updates take effect immediately', async t => {
  const f = await fixture(t)
  await f.call('create_tool', example)
  assert.deepEqual(await f.call('list_skills', {}), [])
  await assert.rejects(f.call('load_skill', { name: example.name }), /会话场景/)
  await assert.rejects(f.call('run_skill_tool', { name: example.name, tool: example.name, arguments: { n: 4 } }), /会话场景/)
  await assert.rejects(f.call('create_tool', example), /同名/)
  await assert.rejects(f.call('create_tool', { ...example, name: 'list_skills' }), /冲突/)
  await assert.rejects(f.call('create_skill', { ...guide, tools: [example] }), /冲突/)
  await assert.rejects(f.call('create_tool', { ...example, name: 'broken', code: 'return 9' }), /测试失败/)
  assert.equal(f.has('broken'), false)
  await assert.rejects(f.call('create_tool', { ...example, name: 'no_tests', tests: [] }))
  await assert.rejects(f.call('create_tool', { ...example, name: 'bad_output', code: 'console.log(123); return input.n + 1' }), /JSON/)
  const original = f.repository.read(example.name).contentHash
  await assert.rejects(f.call('update_tool', { ...example, code: updated.code }), /测试失败/)
  assert.equal(f.repository.read(example.name).contentHash, original)
  await f.call('update_tool', updated)
  assert.equal((await f.call(example.name, { n: 7 }) as { output: number }).output, 9)
  await f.call('test_tool', { name: example.name, tests: [{ input: { n: 9 }, expected: 11 }] })
  assert.deepEqual((await f.manage('inspect', example.name) as { tools: unknown[] }).tools, [updated])
  await f.manage('disable', example.name)
  assert.equal(f.has(example.name), false)
  await assert.rejects(f.call('test_tool', { name: example.name }), /启用/)
  await f.manage('enable', example.name)
  assert.equal(f.has(example.name), true)
  await f.manage('uninstall', example.name)
  assert.deepEqual(await f.manage('list'), [])
})

test('a bundle owns its scripts and references, retaining them on instruction changes without absorbing shared tools', async t => {
  const f = await fixture(t)
  const files = [{ path: 'references/usage.md', content: '示例说明' }, { path: 'scripts/helper.mjs', content: 'export const amount = 1' }]
  const spec = { ...example, code: "return input.n + (await import('./helper.mjs')).amount" }
  await f.call('create_tool', { ...example, name: 'common_add' })
  await f.call('create_skill', { ...guide, tools: [spec], files })
  await f.call('update_skill', { name: guide.name, content: '先用 common_add，再用 add_one。' })
  const item = f.repository.read(guide.name)
  assert.equal(item.scope, 'session')
  assert.deepEqual(item.tools, [example.name])
  assert.ok(item.files.includes('references/usage.md'))
  assert.deepEqual((await f.manage('inspect', guide.name) as { files: unknown[] }).files, files)
  await f.call('update_tool', { ...updated, skill: guide.name })
  await f.call('test_tool', { name: example.name, skill: guide.name })
  await assert.rejects(f.call('update_skill', { name: guide.name, files: [{ path: 'scripts/../outside.js', content: '' }] }))
  await f.manage('disable', guide.name)
  assert.equal(f.has(example.name), false)
  assert.equal(f.has('common_add'), true)
  await f.manage('enable', guide.name)
  await f.manage('uninstall', guide.name)
  assert.equal(f.has(example.name), false)
  assert.equal(f.has('common_add'), true)
})

test('session, role, account and channel catalogs isolate creation, management and actual registration', async t => {
  const f = await fixture(t)
  const other = f.sessions.create('第二会话').id
  await f.call('create_skill', guide)
  await f.call('create_tool', { ...example, scope: 'role' })
  await f.call('create_tool', { ...example, name: 'app_only', scope: 'channel' })
  await f.call('create_tool', { ...example, name: 'account_add', scope: 'user' })
  assert.equal(f.client(other).has(example.name), true)
  const b = f.client(other, 'role-B')
  assert.equal(b.has(example.name), false)
  assert.equal(b.has('app_only'), true)
  await assert.rejects(b.manage('disable', example.name), /没有可管理/)
  await assert.rejects(b.call('load_skill', { name: guide.name }), /not installed/)
  assert.equal(f.client(other, 'role-B', 'douyin').has('app_only'), false)
  assert.equal(f.client(other, 'role-B', 'douyin').has('account_add'), true)
  assert.throws(() => f.repository.enable('account_add', false), /project scope/)
  await assert.rejects(f.client(other, '').call('create_skill', { ...guide, name: 'role-check', scope: 'role' }), /角色/)
  for (const context of [f.client(other, 'role-A', 'qq'), f.client(other, 'role-A', 'internal', 'self_awake'),
    f.client(other, 'role-A', 'internal', 'subagent')]) {
    for (const name of [example.name, 'create_tool', 'test_tool', 'manage_capabilities', 'create_skill']) assert.equal(context.has(name), false)
  }
  await f.skills.releaseWorkspace(f.sessionId)
  assert.throws(() => f.client().repository.read(guide.name), /not installed/)
  assert.equal(f.client().has(example.name), true)
})

test('body edits retain channel limits and cannot replace a newer definition during approval', async t => {
  const f = await fixture(t)
  await f.call('create_skill', { ...guide, content: '---\nmetadata:\n  edenagent:\n    channels: [app]\n---\noriginal' })
  f.permissions.setMode('restricted')
  const stale = assert.rejects(f.call('update_skill', { name: guide.name, content: 'older' }), /已变化/)
  const request = await f.pending()
  f.permissions.setMode('takeover')
  await f.call('update_skill', { name: guide.name, content: 'newer' })
  f.permissions.resolve(request.id, true)
  await stale
  assert.match(f.repository.read(guide.name).content!, /newer/)
  assert.deepEqual(f.repository.read(guide.name).channels, ['app'])
  await assert.rejects(f.client(f.sessionId, 'role-A', 'douyin').manage('inspect', guide.name), /没有可管理/)
})

test('account identity is supplied by the host and self-authored tools never cross authenticated accounts', async t => {
  const f = await fixture(t)
  const account = (userId: string) => ({ userId, coreBaseUrl: 'https://example.invalid/', key: accountKey('https://example.invalid/', userId) })
  const a = account('a'), b = account('b'), owners = new SessionOwnership(f.database)
  const other = f.sessions.create('第二账号').id
  owners.assign(f.sessionId, a.key)
  owners.assign(other, b.key)
  await withAccount(a, () => f.call('create_tool', { ...example, scope: 'user' }))
  withAccount(a, () => assert.equal(f.skills.repository.read(example.name).standalone, true))
  withAccount(b, () => {
    assert.equal(f.client(other).has(example.name), false)
    assert.throws(() => f.repository.read(example.name), /账号/)
  })
})

test('denial and stale approvals reject pending writes and a saved tool still needs execution approval', async t => {
  const f = await fixture(t)
  f.permissions.setMode('full_access')
  const denied = assert.rejects(f.call('create_tool', example), /Permission denied/)
  const request = await f.pending()
  assert.equal(request.capability, 'shell.skill.author')
  assert.equal(f.has(example.name), false)
  f.permissions.resolve(request.id, false)
  await denied
  assert.equal(f.has(example.name), false)
  const stale = assert.rejects(f.call('create_tool', example), /已变化/)
  const approval = await f.pending()
  new WorkspaceRepository(f.database, f.sessionId).bumpSessionRevision()
  f.permissions.resolve(approval.id, true)
  await stale
  assert.equal(f.has(example.name), false)
  f.permissions.setMode('takeover')
  await f.call('create_tool', example)
  f.permissions.setMode('full_access')
  const stopped = assert.rejects(f.call(example.name, { n: 1 }), /Permission denied/)
  const execution = await f.pending()
  assert.equal(execution.capability, 'shell.skill.execute')
  f.permissions.resolve(execution.id, false)
  await stopped
})
