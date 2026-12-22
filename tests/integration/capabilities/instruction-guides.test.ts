import { SelectionRepository } from '../../../src/modules/capabilities/selection-repository.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { EdenDatabase } from '@eden/store'
import { builtinSkillSnapshots, createSkillSnapshot, SkillRepository } from '../../../src/modules/skills/index.ts'
import { SessionCapabilities } from '../../../src/modules/capabilities/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { captureRoleSkills } from '../../../src/modules/subagents/role-skills.ts'
import { assertRoleSkillPolicy } from '../../../src/modules/subagents/role-skill-policy.ts'
import { rolePolicy } from '../../../src/modules/subagent-execution/index.ts'
import { capabilityFixture, fixtureTool } from './fixture.ts'

test('bundled instructions have no tool manifests and remain readable without command execution', t => {
  const database = new EdenDatabase(':memory:', 'local')
  t.after(() => database.close())
  const sessions = new SessionRepository(database, 'local')
  const session = sessions.create('read only')
  let catalogReads = 0
  const guides: SkillRepository = new SkillRepository(database, undefined, undefined, () => scope.skillCapabilities(false), undefined, undefined, builtinSkillSnapshots)
  const scope: SessionCapabilities = new SessionCapabilities(database, sessions.events, guides, () => ({
    sessionId: session.id, profile: 'user_chat', sourceChannel: 'app', owner: '', workspaceRoot: '',
  }), () => { catalogReads++; return [fixtureTool('read_file')] })
  assert.ok(guides.list().length)
  for (const guide of builtinSkillSnapshots()) {
    assert.doesNotMatch(guide.content.split('\n---\n')[0]!, /^\s*tools:/m)
    assert.deepEqual(guide.tools, [])
  }
  for (const name of ['workspace', 'ui-development']) {
    const guide = guides.read(name)
    assert.match(guide.content!, /exec_command/)
    assert.equal(guide.available, true)
    assert.deepEqual(scope.loadSkill(name), { name, tools: [], missingTools: [] })
  }
  assert.equal(catalogReads, 0, 'listing, reading and selecting plain instructions do not need a tool registry')
  assert.equal(scope.registry().lookup('exec_command'), undefined)
  assert.ok(scope.registry().lookup('read_file'))
  assert.equal(scope.loadTools([{ id: 'exec_command' }]).failed.length, 1)
  assert.deepEqual(scope.discover({ query: '', offset: 0, limit: 20 }).selections.map(item => item.kind), ['skill', 'skill'])
  const previous = new SelectionRepository(database, sessions.events)
  const old = { kind: 'skill' as const, key: 'eden-memory', workspaceRoot: '@system', contextRoot: '',
    revision: '89fbd94b1c78059434201cc01d0516ea43137d83dd2e737d85595642353225da', enabled: true, tools: [] }
  const memory = () => scope.discover({ query: '', offset: 0, limit: 20 }).selections.filter(item => item.key.endsWith('memory'))
  previous.save(session.id, '', [{ ...old, revision: 'unknown' }])
  assert.deepEqual(memory().map(item => item.status), ['stale'])
  previous.save(session.id, '', [old])
  assert.deepEqual(memory(), [{ kind: 'skill', key: 'memory', enabled: true, status: 'loaded' }])
  assert.equal(scope.unloadSkill('eden-memory').unloaded, true)
  assert.deepEqual(memory().map(item => item.status), ['unloaded'])
  assert.equal(scope.loadSkill('eden-memory').name, 'memory')
  assert.deepEqual(memory().map(item => item.status), ['loaded'])
  assert.throws(() => captureRoleSkills(['esp32'], guides), /subagent profile/)
  const snapshots = captureRoleSkills(['workspace', 'shared-library'], guides)
  assert.ok(snapshots.every(snapshot => snapshot.toolDependencies?.length === 0))
  assert.doesNotThrow(() => assertRoleSkillPolicy(snapshots, rolePolicy('researcher')))
})

test('standalone Markdown uses host tools independently, legacy declarations still enforce missing dependencies and child policy', async t => {
  const f = await capabilityFixture(); t.after(() => f.close())
  const install = (name: string, declaration: string) => {
    const content = `---\nname: ${name}\ndescription: Guide\n${declaration}---\nRead with read_file. Build with exec_command.`
    const skill = createSkillSnapshot({ 'SKILL.md': Buffer.from(content).toString('base64') }, name)
    const preview = f.skills.preview(skill, { type: 'generated', uri: '', ref: '', subpath: '' }, 'user')
    return f.skills.install(preview.previewID)
  }
  f.setTools([fixtureTool('read_file')])
  assert.equal(install('plain-guide', '').available, true)
  const legacy = install('legacy-guide', 'metadata:\n  edenagent:\n    profiles: [user_chat, subagent]\n    tools: [exec_command]\n')
  assert.equal(legacy.available, false)
  assert.deepEqual(legacy.missingTools, ['exec_command'])
  assert.throws(() => captureRoleSkills(['legacy-guide'], f.skills), /missing tools: exec_command/)
  const scope = f.capabilities()
  assert.deepEqual(scope.loadSkill('plain-guide').tools, [])
  assert.deepEqual(scope.loadSkill('legacy-guide').missingTools, ['exec_command'])
  assert.match(scope.registeredTools().find(t => t.name === 'list_skills')!.contextHint!.content, /"missingTools":\["exec_command"\]/)
  f.setTools([fixtureTool('read_file'), fixtureTool('exec_command')])
  assert.deepEqual(scope.loadSkill('legacy-guide').tools.map(tool => tool.name), ['exec_command'])
  assert.throws(() => assertRoleSkillPolicy(captureRoleSkills(['legacy-guide'], f.skills), rolePolicy('researcher')), /excluded by the child policy/)
  f.skills.enable('plain-guide', false)
  assert.ok(scope.registry().lookup('read_file'))
  assert.equal(f.permissions.list().length, 0)
})

test('a saved diary tool cannot be rediscovered or loaded outside a wake session', async t => {
  const f = await capabilityFixture(); t.after(() => f.close())
  f.setTools([fixtureTool('write_diary'), fixtureTool('get_self_awake_context'), fixtureTool('set_self_awake_timer')])
  f.setProfile('self_awake'); f.setChannel('internal')
  const scope = f.capabilities()
  assert.equal(scope.loadTools([{ id: 'write_diary' }]).loaded.length, 1)
  const diary = scope.registeredTools().find(t => t.name === 'write_diary')!
  f.setProfile('user_chat'); f.setChannel('app')
  assert.throws(() => diary.resolveCall!({}), /scope changed/)
  assert.equal(scope.registry().lookup('write_diary'), undefined)
  assert.equal(scope.loadTools([{ id: 'builtin:write_diary' }]).failed.length, 1)
  assert.deepEqual(scope.discover({ query: 'write_diary', offset: 0, limit: 10 }).selections, [])
  assert.ok(scope.registry().lookup('get_self_awake_context'))
  assert.ok(scope.registry().lookup('set_self_awake_timer'))
})
