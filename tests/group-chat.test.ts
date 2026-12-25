import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { SessionRepository, SessionService } from '../src/modules/sessions/index.ts'
import { sessionRoutes } from '../src/transport/rpc/session.routes.ts'
import { candidates } from '../src/modules/director/addressing.ts'
import { directorRoster } from '../src/modules/director/roster.ts'

const avatar = 'data:image/jpeg;base64,/9j/2Q=='
const participants = ['甲', '乙', '丙'].map((actorName, index) => ({ actorName, characterId: index + 1 }))
function open(filename: string) {
  const db = new EdenDatabase(filename, 'local')
  const repo = new SessionRepository(db, 'local')
  const service = new SessionService(repo, () => undefined, () => [])
  return { db, repo, routes: sessionRoutes(service), async close() { await service.close(); db.close() } }
}

test('group profile survives restart, membership changes and rollback without replacing the conversation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-group-'))
  const file = path.join(root, 'test.db')
  let f = open(file)
  try {
    const original = f.repo.create('单聊', [{ ...participants[0], actorId: 1 }])
    const sessionId = original.id
    f.repo.events.append(sessionId, null, 'agent.message_end', { messageId: 'old', message: { role: 'user', content: '历史消息' } })
    await f.routes['session.set_participants']!({ sessionId, participants, title: '项目组', groupAvatar: avatar })
    await f.close()
    f = open(file)
    const loaded = f.repo.read(sessionId)
    assert.equal(loaded.groupAvatar, avatar)
    assert.equal(loaded.title, '项目组')
    assert.equal(loaded.titleSource, 'user')
    assert.equal(loaded.participants.length, 3)
    assert.equal(f.repo.events.messages(sessionId, undefined, 10).items.length, 1)
    const selected = candidates(directorRoster(loaded.participants), '@乙 你好', [])
    assert.deepEqual(selected.actors.map(p => p.actorName), ['乙'])
    f.db.connection.exec("CREATE TRIGGER reject_title BEFORE INSERT ON events WHEN NEW.kind='session.title_updated' BEGIN SELECT RAISE(ABORT,'profile failure'); END")
    await assert.rejects(Promise.resolve(f.routes['session.set_participants']!({ sessionId, participants: participants.slice(0, 2), title: '失败', groupAvatar: null })), /profile failure/)
    assert.deepEqual(f.repo.read(sessionId), loaded)
    f.db.connection.exec('DROP TRIGGER reject_title')
    await f.routes['session.set_participants']!({ sessionId, participants: participants.slice(0, 2), groupAvatar: null })
    assert.equal(f.repo.read(sessionId).groupAvatar, undefined)
    await f.routes['session.set_participants']!({ sessionId, participants: participants.slice(0, 1) })
    assert.equal(f.repo.read(sessionId).participants.length, 1)
  } finally { await f.close(); await rm(root, { recursive: true, force: true }) }
})

test('group creation supports custom avatars and rejects unsupported content or duplicate characters', async () => {
  const f = open(':memory:')
  try {
    const create = (groupAvatar: string, roster = participants) => f.routes['session.create']!({ title: '群聊', participants: roster, groupAvatar })
    await create(avatar)
    assert.equal(f.repo.list()[0]?.groupAvatar, avatar)
    for (const url of ['javascript:alert(1)', 'data:image/svg+xml;base64,Pg==', avatar + 'A'.repeat(33000)]) {
      await assert.rejects(async () => create(url))
    }
    await assert.rejects(async () => create(avatar, participants.slice(0, 1)))
    await assert.rejects(async () => create(avatar, [...participants, participants[0]!]))
    assert.equal(f.repo.list().length, 1)
  } finally { await f.close() }
})
