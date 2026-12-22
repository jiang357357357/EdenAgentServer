import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import type { SkillInfo } from '@eden/api'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { WorkspaceService } from '../../../src/modules/workspace/index.ts'
import { douyinTools } from '../../../src/modules/douyin-channel/index.ts'
import { SessionCapabilities } from '../../../src/modules/capabilities/index.ts'
import { SkillRepository, SkillService, builtinSkillSnapshots, skillTools } from '../../../src/modules/skills/index.ts'
import { captureRoleSkills } from '../../../src/modules/subagents/role-skills.ts'
import { skillRoutes } from '../../../src/transport/rpc/skill.routes.ts'
import { capabilityFixture, fixtureTool } from './fixture.ts'

const douyinNames = ['douyin_query', 'douyin_execute', 'send_douyin_file', 'send_douyin_blob']

test('management, model summaries, discovery and direct reads agree on app, ESP32, Douyin, QQ and internal scopes', async t => {
  const db = new EdenDatabase(':memory:', 'mon')
  const sessions = new SessionRepository(db, 'mon'), permissions = new PermissionService(db, sessions.events)
  const workspace = new WorkspaceService(db, [])
  const skills: SkillRepository = new SkillRepository(db, undefined, undefined,
    sessionId => capabilities(sessionId!).skillCapabilities(false), undefined, undefined, builtinSkillSnapshots)
  const service = new SkillService(skills)
  t.after(async () => { await service.close(); db.close() })
  function capabilities(id: string): SessionCapabilities {
    const { purpose: profile, sourceChannel } = sessions.read(id), turn = randomUUID()
    const scope: SessionCapabilities = new SessionCapabilities(db, sessions.events, skills,
      () => ({ sessionId: id, owner: '', profile, sourceChannel, workspaceRoot: '' }),
      context => [...douyinTools(db, sessions, permissions, workspace, id, turn),
        ...skillTools(service, permissions, id, turn, context, () => scope.skillCapabilities(false), {
          load: (name, expected) => scope.loadSkill(name, expected), unload: name => scope.unloadSkill(name),
        })])
    return scope
  }
  const routes = skillRoutes(service, workspace)
  for (const sourceChannel of ['app', 'esp32', 'douyin', 'qq', 'internal'] as const) {
    const purpose = sourceChannel === 'internal' ? 'self_awake' : 'user_chat'
    const { id } = sessions.create(sourceChannel, [{ actorId: 1, characterId: 2 }], null, { purpose, sourceChannel })
    const scope = capabilities(id), registry = scope.registry(), allowed = sourceChannel === 'douyin'
    const managed = await routes['skill.list']!({ sessionId: id }) as SkillInfo[]
    const guide = managed.find(item => item.name === 'douyin')!
    assert.deepEqual(guide.channels, ['douyin'])
    assert.equal(guide.available, allowed)
    assert.equal(guide.scopeMismatch, allowed ? undefined : 'channel')
    assert.deepEqual(guide.missingTools, [])
    assert.equal(managed.find(item => item.name === 'self-awake')!.scopeMismatch, purpose === 'self_awake' ? undefined : 'profile')
    assert.deepEqual(registry.tools.filter(item => douyinNames.includes(item.name)).map(item => item.name), allowed ? douyinNames : [])
    if (sourceChannel === 'qq') {
      assert.equal(registry.lookup('list_skills'), undefined)
      assert.equal(registry.lookup('load_skill'), undefined)
      assert.throws(() => scope.loadSkill('douyin'), /unavailable/)
      continue
    }
    const context = { callId: randomUUID(), signal: new AbortController().signal }
    const hint = scope.registeredTools().find(tool => tool.name === 'list_skills')!.contextHint!.content
    const list = await registry.find('list_skills').execute({}, context) as SkillInfo[]
    assert.equal(hint.includes('"name":"douyin"'), allowed)
    assert.equal(list.some(skill => skill.name === 'douyin'), allowed)
    assert.equal(list.some(skill => skill.name === 'self-awake'), purpose === 'self_awake')
    assert.ok(list.some(skill => skill.name === 'contact'))
    assert.ok(hint.includes('"name":"esp32"'))
    assert.ok(list.some(skill => skill.name === 'esp32'))
    const esp = await registry.find('load_skill').execute({ name: 'esp32' }, context) as { content: string; loaded: { tools: unknown[] } }
    assert.deepEqual(esp.loaded.tools, [])
    for (const entry of ['list_esp32_devices', 'control_esp32_device', 'get_esp32_command_status',
      'device.status', 'device.set', 'call.start', 'message.send', 'notification.show', 'call.status']) {
      assert.ok(esp.content.includes(entry), entry)
    }
    for (const name of ['contact', 'reminders']) {
      const guide = await registry.find('read_skill').execute({ name }, context) as { content: string }
      assert.match(guide.content, /esp32 技能/)
    }
    const browser = list.find(skill => skill.name === 'browser')!
    assert.equal(registry.lookup('browser_inspect'), undefined)
    assert.equal(browser.available, true)
    assert.deepEqual(browser.missingTools, [])
    if (allowed) {
      assert.deepEqual(scope.loadSkill('douyin').tools, [])
      assert.deepEqual(scope.loadTools(douyinNames.map(id => ({ id }))).loaded.map(tool => tool.name), douyinNames)
    } else {
      assert.throws(() => scope.loadSkill('douyin'), /unavailable/)
      assert.equal(scope.loadTools(douyinNames.map(id => ({ id }))).failed.length, 4)
      for (const name of ['load_skill', 'read_skill', 'read_skill_file']) {
        const input = name === 'read_skill_file' ? { name: 'douyin', path: 'SKILL.md' } : { name: 'douyin' }
        await assert.rejects(registry.find(name).execute(input, context), /当前会话场景/)
      }
    }
  }
})

test('restricted code tools and saved records stay within the declared channel, including forwarded calls', async t => {
  const f = await capabilityFixture(); t.after(() => f.close())
  assert.throws(() => f.install('invalid', 'invalid', [], ['unknown']))
  assert.throws(() => f.install('invalid', 'invalid', [], []))
  f.setChannel('douyin')
  f.install('echo-skill', 'scoped instructions', [], ['douyin'])
  const scope = f.capabilities()
  scope.loadSkill('echo-skill')
  f.exposeEcho()
  const old = scope.registeredTools().find(tool => tool.name === 'echo_skill')!
  assert.ok(old)
  assert.throws(() => captureRoleSkills(['echo-skill'], f.skills), /internal sessions/)
  f.setChannel('app')
  assert.throws(() => old.resolveCall!({ text: 'old call' }), /execution scope changed/)
  assert.equal(scope.registry().lookup('echo_skill'), undefined)
  const result = scope.discover({ query: 'echo', offset: 0, limit: 10 })
  assert.deepEqual(result.tools, [])
  assert.deepEqual(result.selections, [])
  assert.equal(scope.unloadSkill('echo-skill').unloaded, false)
  const generic = scope.registeredTools().find(tool => tool.name === 'run_skill_tool')!
  const input = { name: 'echo-skill', tool: 'echo_skill', arguments: { text: 'blocked' } }
  assert.throws(() => generic.resolveCall!(input), /当前会话场景/)
  await assert.rejects(generic.execute(input, { callId: randomUUID(), signal: new AbortController().signal }), /当前会话场景/)
  assert.equal(f.permissions.list().length, 0)
  f.setChannel('douyin')
  assert.equal(scope.discover({ query: 'echo', offset: 0, limit: 10 }).selections.length, 2)
})

test('skills with disjoint channels can re-enable the same tool name without masking actual conflicts', async t => {
  const f = await capabilityFixture(); t.after(() => f.close())
  f.install('app-echo', 'App', [], ['app'])
  f.install('douyin-echo', 'Douyin', [], ['douyin'])
  f.skills.enable('douyin-echo', false)
  f.skills.enable('douyin-echo', true)
  assert.equal(f.capabilities().registry().find('echo_skill').identity, 'skill:app-echo:echo_skill')
  f.setChannel('douyin')
  assert.equal(f.capabilities().registry().find('echo_skill').identity, 'skill:douyin-echo:echo_skill')
  f.install('shared-echo', 'All')
  assert.equal(f.capabilities().registry().lookup('echo_skill'), undefined)
  assert.deepEqual(f.skills.read('shared-echo').toolConflicts[0]?.identities.sort(),
    ['skill:douyin-echo:echo_skill', 'skill:shared-echo:echo_skill'])
  f.skills.enable('shared-echo', false)
  assert.throws(() => f.skills.enable('shared-echo', true), /同名/)
  f.setTools([fixtureTool('echo_skill')])
  assert.equal(f.capabilities().registry().find('echo_skill').identity, 'builtin:echo_skill')
  assert.deepEqual(f.skills.read('douyin-echo').missingTools, ['echo_skill'])
  f.setTools([fixtureTool('echo_skill'), fixtureTool('echo_skill')])
  assert.throws(() => f.capabilities().registry(), /Conflicting runtime tool name/)
})
