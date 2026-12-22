import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { recordedModel } from '@eden/runtime-pi/testing'
import { loadConfig } from '../../../src/bootstrap/config.ts'
import { startServer } from '../../../src/bootstrap/container.ts'
import { randomUUID } from 'node:crypto'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'
import { DesktopReminderRepository } from '../../../src/modules/notifications/index.ts'
import { ReminderReplies } from '../../../src/modules/notifications/replies.ts'

test('wake card continues in one private chat, quotes its source and deduplicates retries', async t => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-card-chat-'))
  const model = await recordedModel([{ text: '可以，陪你一会儿。' }, { text: '好的。' }])
  let server: Awaited<ReturnType<typeof startServer>> | undefined
  t.after(async () => {
    try { await server?.close() }
    finally { await model.close(); await rm(root, { recursive: true, force: true }) }
  })
  server = await startServer({ ...loadConfig({ EDEN_AGENT_DATA_ROOT: root, EDEN_AGENT_PORT: '0' }), model: model.config })
  await server.memoryExtractions.close()
  const repo = server.sessions.repository
  const people = [{ actorId: 1, characterId: 11, characterName: 'Rio' }]
  const wake = repo.create('wake', people, {}, { purpose: 'self_awake', sourceChannel: 'internal' })
  const inputs = new InputRepository(repo.database, repo.events)
  inputs.enqueue(wake.id, 'wake', 'fixture')
  const turn = inputs.claim(wake.id)!
  const reminders = new DesktopReminderRepository(repo)
  const notice = reminders.create(wake.id, turn.turnId, { title: '晚安', message: '该休息了' }, 'wake-test')
  inputs.finish(turn)
  const replies = new ReminderReplies(reminders, server.sessions)
  const request = { id: notice.id, requestId: randomUUID(), text: '陪我一下' }
  assert.equal(reminders.list({})[0]?.canReply, true)
  const other = repo.create('wrong', [{ actorId: 2, characterId: 22 }])
  assert.throws(() => replies.send({ ...request, sessionId: other.id }), /角色/)
  const streamed: string[] = []
  const stop = repo.events.subscribe(event => {
    if (event.kind === 'agent.message_update' && event.turnId) {
      const value = replies.progress({ ...request, sessionId: event.sessionId, turnId: event.turnId })
      if (value.state === 'running' && value.text) streamed.push(value.text)
    }
  })
  const first = replies.send(request)
  assert.notEqual(first.sessionId, wake.id)
  assert.equal(replies.send(request).turnId, first.turnId)
  assert.deepEqual(repo.read(first.sessionId).participants, people)
  await server.sessions.waitForIdle(first.sessionId)
  stop()
  assert.ok(streamed.length > 0, 'running reply exposes public text before completion')
  assert.deepEqual(replies.progress({ ...request, ...first }), { state: 'completed', text: '可以，陪你一会儿。' })
  const messages = JSON.stringify(model.requests[0]!.messages)
  assert.match(messages, /该休息了/)
  assert.match(messages, /陪我一下/)
  const second = { ...request, requestId: randomUUID(), sessionId: first.sessionId }
  const next = replies.send(second)
  assert.notEqual(next.turnId, first.turnId)
  await server.sessions.waitForIdle(first.sessionId)
  assert.equal(replies.progress({ ...second, ...next }).text, '好的。')
  assert.throws(() => replies.progress({ ...request, ...next }))
  reminders.transition(notice.id, 'closed')
  assert.throws(() => replies.send(second))
  assert.equal(repo.database.connection.prepare('SELECT count(*) AS n FROM inputs WHERE session_id=? AND text=?').get(first.sessionId, request.text)?.n, 2)
})
