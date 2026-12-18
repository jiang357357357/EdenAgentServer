import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { SessionCapabilities } from '../../../src/modules/capabilities/index.ts'
import { SkillRepository, SkillService, builtinSkillSnapshots, skillTools } from '../../../src/modules/skills/index.ts'

const name = 'environment-doctor'
for (const realm of ['local', 'mon'] as const) {
  test(`${realm} exposes the environment guide and its text resources without granting shell access`, async t => {
    const db = new EdenDatabase(':memory:', realm)
    const sessions = new SessionRepository(db, realm)
    const permissions = new PermissionService(db, sessions.events)
    const repository = new SkillRepository(db, undefined, undefined, undefined, undefined, undefined, builtinSkillSnapshots)
    const service = new SkillService(repository)
    t.after(async () => { await service.close(); db.close() })
    const session = sessions.create('doctor'), turn = randomUUID()
    const scope: SessionCapabilities = new SessionCapabilities(db, sessions.events, repository,
      () => ({ sessionId: session.id, owner: '', profile: 'user_chat', sourceChannel: 'app', workspaceRoot: '' }),
      context => skillTools(service, permissions, session.id, turn, context, () => scope.skillCapabilities(false), {
        load: (id, expected) => scope.loadSkill(id, expected), unload: id => scope.unloadSkill(id),
      }))
    const invoke = (tool: string, input: Record<string, unknown>) =>
      scope.registry().find(tool).execute(input, { callId: randomUUID(), signal: new AbortController().signal })
    const entry = repository.read(name)
    assert.equal(entry.displayName, '环境诊断与修复')
    assert.equal(entry.sourceType, 'builtin')
    assert.deepEqual(entry.profiles, ['user_chat', 'subagent'])
    assert.deepEqual(entry.codeTools, [])
    const list = await invoke('list_skills', {})
    assert.ok(Array.isArray(list) && list.some(item => item && typeof item === 'object' && 'name' in item && item.name === name && !('content' in item)))
    const loaded = await invoke('load_skill', { name })
    assert.ok(loaded && typeof loaded === 'object' && !Array.isArray(loaded))
    assert.equal(loaded.content, entry.content)
    assert.deepEqual(loaded.tools, [])
    assert.equal(scope.registry().lookup('exec_command'), undefined)
    const resources = entry.files.filter(file => file !== 'SKILL.md')
    assert.equal(resources.length, 10)
    const text: string[] = [entry.content!]
    for (const path of resources) {
      const raw = await invoke('read_skill_file', { name, path })
      assert.ok(raw && typeof raw === 'object' && !Array.isArray(raw))
      assert.equal(raw.encoding, 'base64')
      const content = Buffer.from(String(raw.content), 'base64').toString('utf8')
      assert.deepEqual(await invoke('read_skill_file', { name, path, encoding: 'utf8' }), { name, path, encoding: 'utf8', content })
      text.push(content)
    }
    const links = text.join('\n').match(/(?:scripts|references)\/[\w-]+\.(?:md|ps1|sh|py)/g)
    assert.deepEqual(new Set(links), new Set(resources))
    await assert.rejects(invoke('read_skill_file', { name, path: '../other', encoding: 'utf8' }), /not in the installed/)
    assert.equal(permissions.list(session.id).length, 0)
    const awake = skillTools(service, permissions, session.id, turn, { profile: 'self_awake', sourceChannel: 'internal' })
    await assert.rejects(awake.find(tool => tool.name === 'load_skill')!.execute({ name },
      { callId: randomUUID(), signal: new AbortController().signal }), /不适用于/)
    repository.enable(name, false)
    await assert.rejects(invoke('read_skill_file', { name, path: resources[0], encoding: 'utf8' }), /不可由模型调用/)
  })
}
