import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { recordedModel } from '@eden/runtime-pi/testing'
import { serviceSignature } from '@eden/integrations'
import { EdenDatabase } from '@eden/store'
import { DouyinChannelBridge } from '../../../src/modules/douyin-channel/index.ts'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import type { MonBindingService } from '../../../src/modules/mon/index.ts'
import { withAccount, accountKey } from '../../../src/modules/accounts/index.ts'
import { DouyinChannelHttp } from '../../../src/transport/http/douyin-channel.ts'
import { mockSharedCatalog } from './qq-shared-catalog.ts'
import { channelPeer } from '../../../src/modules/sessions/channel-peer.ts'
import { BlobService, BlobRepository } from '../../../src/modules/blobs/index.ts'
import { AttachmentService } from '../../../src/modules/attachments/index.ts'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { QuestionService, questionTool } from '../../../src/modules/questions/index.ts'
import { UiPreferenceRepository } from '../../../src/modules/ui-preferences/index.ts'

const questionInput = { questions: [{ header: '格式', question: '选择结果格式', options: [{ label: 'JSON', description: '结构化' }], multiple: false, custom: true }] }
async function fixture(interactive = false, progress?: string) {
  const database = new EdenDatabase(':memory:', 'mon'), repository = new SessionRepository(database, 'mon')
  const root = await mkdtemp(path.join(os.tmpdir(), 'eden-douyin-vision-'))
  const blobs = new BlobService(root, new BlobRepository(database)), attachments = new AttachmentService(blobs)
  const model = await recordedModel(interactive ? [{ tool: 'request_user_input', input: questionInput,
    ...(progress ? { text: progress, thinking: '此段推理不应作为对外正文' } : {}) }, { text: '已选 JSON' },
    { tool: 'request_user_input', input: questionInput }] : [{ text: '合成助手的回答一' }, { text: '合成助手的回答二' }, { text: '合成助手的回答三' }])
  const permissions = new PermissionService(database, repository.events), questions = new QuestionService(repository)
  const sessions = new SessionService(repository, model.config, interactive ? (id, turn) => [questionTool(questions, id, turn)] : undefined,
    undefined, undefined, undefined, attachments)
  const identity = { coreBaseUrl: 'https://fixture.invalid', secret: 'synthetic-douyin-secret', userId: '7' }
  const account = { key: accountKey(identity.coreBaseUrl, identity.userId), coreBaseUrl: identity.coreBaseUrl, userId: '7' }
  const bridge = new DouyinChannelBridge(identity, database, sessions, { catalog: async () => {} } as unknown as MonBindingService, blobs, permissions, questions)
  const input = { schema_version: 'douyin-turn.v2', user_id: '7', account_id: '100', kind: 'private', target_id: '200',
    sender_id: '200', binding_id: randomUUID(), character_id: 2, message_id: 'native-1', text: '第一个合成问题' }
  return { database, repository, model, sessions, identity, bridge, account, input, permissions, questions,
    async close() { await bridge.close(); await sessions.close(); questions.close(); await model.close(); database.close(); await rm(root, { recursive: true, force: true }) } }
}

test('Douyin account reply lengths reach actual model instructions independently of app preferences, including reused conversations', { timeout: 90_000 }, async t => {
  const f = await fixture(); t.after(f.close); mockSharedCatalog(t, f.model.config)
  const preferences = new UiPreferenceRepository(f.database)
  withAccount(f.account, () => preferences.updateReplyLength('2', 'long'))
  const system = (index: number) => JSON.stringify((f.model.requests[index]!.messages as { role: string; content: unknown }[]).find(message => message.role === 'system')?.content)
  const first = await f.bridge.submit({ ...f.input, reply_length: 'short' }) as { input_id: string; session_id: string }
  await f.sessions.waitForIdle(first.session_id); assert.match(system(0), /聊天回复长度偏好：简短回答/)
  const second = await f.bridge.submit({ ...f.input, message_id: 'length-2', reply_length: 'long' }) as typeof first
  assert.equal(second.session_id, first.session_id); await f.sessions.waitForIdle(second.session_id)
  assert.match(system(1), /聊天回复长度偏好：详细展开/)
  await f.bridge.submit({ ...f.input, message_id: 'length-3' }); await f.sessions.waitForIdle(first.session_id)
  assert.match(system(2), /聊天回复长度偏好：自然展开/)
  assert.match(system(0), /本轮用户明确要求的长度优先/)
  const metadata = JSON.parse(String(f.database.connection.prepare('SELECT metadata_json FROM inputs WHERE id=?').get(first.input_id)?.metadata_json))
  assert.equal(metadata.channelContext.reply_length, 'short'); assert.deepEqual(metadata.replyLengths, {})
  assert.equal(withAccount(f.account, () => preferences.replyLength('2')).length, 'long')
})

test('a real question resumes through the bound admin response, and cancelling a binding stops its pending turn', { timeout: 30000 }, async t => {
  const f = await fixture(true); t.after(f.close); mockSharedCatalog(t, f.model.config)
  const bound = { user_id: '7', account_id: '100', binding_id: f.input.binding_id }
  const wait = async () => { for (let i = 0; i < 500 && !f.questions.list().length; i++) await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(f.questions.list().length, 1) }
  const first = await f.bridge.submit(f.input) as { input_id: string; session_id: string }; await wait()
  assert.equal(f.bridge.status({ user_id: '7', account_id: '100', kind: 'private', target_id: '200', input_id: first.input_id }).waiting, true)
  const pending = f.bridge.pending(bound).questions[0]!
  const response = { ...bound, session_id: first.session_id, id: pending.id, kind: 'question', answers: [['JSON']] }
  assert.throws(() => f.bridge.respond({ ...response, binding_id: randomUUID() }), /绑定/)
  assert.throws(() => f.bridge.respond({ ...response, user_id: '8' }), /服务账号/)
  assert.throws(() => f.bridge.respond({ ...response, answers: [[]] }), /every question/)
  f.bridge.respond(response); await f.sessions.waitForIdle(first.session_id)
  assert.equal(f.bridge.pending(bound).questions.length, 0); assert.equal(f.model.requests.length, 2)
  assert.match(JSON.stringify(f.model.requests[1]), /answers.*JSON/)
  await f.bridge.submit({ ...f.input, message_id: 'question-two', text: '再次提问' }); await wait()
  await f.bridge.cancel(bound); await f.sessions.waitForIdle(first.session_id)
  assert.equal(f.questions.list().length, 0)
  assert.equal(f.database.connection.prepare('SELECT state FROM inputs ORDER BY created_at DESC LIMIT 1').get()?.state, 'cancelled')
})

test('the first tool-bearing assistant response exposes public text while the tool is running and preserves the final separately', { timeout: 30000 }, async t => {
  const text = '老师，我先确认一下格式。'
  const f = await fixture(true, text); t.after(f.close); mockSharedCatalog(t, f.model.config)
  const turn = await f.bridge.submit(f.input) as { input_id: string; session_id: string }
  const status = { user_id: '7', account_id: '100', kind: 'private', target_id: '200', input_id: turn.input_id }
  for (let i = 0; i < 500 && !f.questions.list().length; i++) await new Promise(resolve => setTimeout(resolve, 20))
  const running = f.bridge.status(status)
  assert.equal(running.status, 'running'); assert.equal(running.waiting, true)
  assert.equal(running.progress?.text, text); assert.ok(running.progress?.id)
  const bound = { user_id: '7', account_id: '100', binding_id: f.input.binding_id }
  const pending = f.bridge.pending(bound).questions[0]!
  f.bridge.respond({ ...bound, session_id: turn.session_id, id: pending.id, kind: 'question', answers: [['JSON']] })
  await f.sessions.waitForIdle(turn.session_id)
  assert.deepEqual(f.bridge.status(status), { status: 'completed', text: '已选 JSON', progress: running.progress })
})

test('restricted mode approvals remain bound to the correct Douyin account and session', async t => {
  const f = await fixture(); t.after(f.close); mockSharedCatalog(t, f.model.config)
  const turn = await f.bridge.submit(f.input) as { session_id: string }; await f.sessions.waitForIdle(turn.session_id)
  const waiting = f.permissions.request({ sessionId: turn.session_id, turnId: randomUUID(), callId: 'approval',
    signal: new AbortController().signal }, 'command.execute', 'synthetic-command', {})
  const bound = { user_id: '7', account_id: '100', binding_id: f.input.binding_id }
  const pending = f.bridge.pending(bound).permissions[0]!
  assert.ok(pending); assert.equal(f.bridge.pending({ ...bound, account_id: '999' }).permissions.length, 0)
  f.bridge.respond({ ...bound, session_id: turn.session_id, id: pending.id, kind: 'permission', allowed: true })
  await waiting; assert.equal(f.bridge.pending(bound).permissions.length, 0)
})

test('a multimodal main model receives actual image bytes and persisted snapshots, without a separate vision model', { timeout: 30000 }, async t => {
  const f = await fixture(); t.after(f.close)
  const catalog = mockSharedCatalog(t, f.model.config); catalog.isMultimodal = true
  const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4//8/AAX+Av5Y8msOAAAAAElFTkSuQmCC'
  const raw = { ...f.input, text: '[用户发送了一个表情包]', image: { mime: 'image/png', data } }
  const accepted = await f.bridge.submit(raw) as { session_id: string; input_id: string }
  await f.sessions.waitForIdle(accepted.session_id)
  const encoded = JSON.stringify(f.model.requests[0])
  assert.match(encoded, /image_url/); assert.ok(encoded.includes(data), 'actual pixels must reach the provider')
  const stored = f.database.connection.prepare('SELECT metadata_json FROM inputs WHERE id=?').get(accepted.input_id)!
  const metadata = JSON.parse(String(stored.metadata_json))
  assert.equal(metadata.attachments[0].kind, 'image'); assert.equal(metadata.attachments[0].byteLength, Buffer.from(data, 'base64').length)
  assert.doesNotMatch(String(stored.metadata_json), /iVBOR/)
  assert.equal((await f.bridge.submit(raw) as { input_id: string }).input_id, accepted.input_id)
  assert.equal(f.model.requests.length, 1)
})

test('text-only model metadata and invalid image signatures fail before model execution', async t => {
  const f = await fixture(); t.after(f.close)
  const catalog = mockSharedCatalog(t, f.model.config)
  const input = { ...f.input, image: { mime: 'image/png', data: Buffer.from('not an image').toString('base64') } }
  await assert.rejects(f.bridge.submit(input), /未启用多模态/)
  catalog.isMultimodal = true
  await assert.rejects(f.bridge.submit(input), /signature/)
  assert.equal(f.model.requests.length, 0)
  assert.equal(f.database.connection.prepare('SELECT COUNT(*) AS n FROM inputs').get()?.n, 0)
})

for (const kind of ['private', 'group']) test(`Douyin ${kind} rotates archived conversations on new deliveries only`, async t => {
  const f = await fixture(); t.after(f.close); mockSharedCatalog(t, f.model.config)
  const input = { ...f.input, kind }
  const first = await f.bridge.submit(input) as { session_id: string; input_id: string }
  await f.sessions.waitForIdle(first.session_id)
  withAccount(f.account, () => f.repository.setArchived(first.session_id, true))
  const peer = { name: '抖音测试对象', avatarUrl: 'https://fixture.invalid/avatar.jpg' }
  const next = await f.bridge.submit({ ...input, message_id: 'new', text: '新问题', peer }) as typeof first
  await f.sessions.waitForIdle(next.session_id)
  const read = (id: string) => withAccount(f.account, () => channelPeer(f.database, f.repository.read(id)))
  assert.deepEqual(read(next.session_id), { accountId: '100', targetId: '200', ...peer })
  assert.equal((await f.bridge.submit({ ...input, peer }) as typeof first).input_id, first.input_id)
  assert.deepEqual(read(first.session_id), { accountId: '100', targetId: '200' })
  assert.notEqual(next.session_id, first.session_id)
  const status = { user_id: '7', account_id: '100', kind, target_id: '200', input_id: first.input_id }
  assert.equal(f.bridge.status(status).text, '合成助手的回答一')
  assert.throws(() => f.bridge.status({ ...status, target_id: '201' }), /不属于/)
  assert.equal((await f.bridge.submit(input) as typeof first).input_id, first.input_id)
  assert.equal(withAccount(f.account, () => f.repository.read(first.session_id)).archived, true)
  assert.doesNotMatch(JSON.stringify(f.model.requests[1]), /第一个合成问题|合成助手的回答一/)
})

test('native binding creates real model turns without a connector; retries, chat boundaries and assistant switches retain identity', { timeout: 90_000 }, async t => {
  const f = await fixture(); t.after(f.close); const catalog = mockSharedCatalog(t, f.model.config)
  const first = await f.bridge.submit(f.input) as { input_id: string; session_id: string }
  await f.sessions.waitForIdle(first.session_id)
  const status = { user_id: '7', account_id: '100', kind: 'private', target_id: '200', input_id: first.input_id }
  assert.deepEqual(f.bridge.status(status), { status: 'completed', text: '合成助手的回答一' })
  assert.equal((await f.bridge.submit(f.input) as { input_id: string }).input_id, first.input_id)
  await assert.rejects(f.bridge.submit({ ...f.input, text: '篡改内容' }), /重复提交/)
  assert.throws(() => f.bridge.submit({ ...f.input, user_id: '8' }), /服务账号/)
  assert.throws(() => f.bridge.status({ ...status, target_id: '201' }), /不属于/)
  const group = await f.bridge.submit({ ...f.input, kind: 'group', message_id: 'native-2', text: '群合成问题' }) as typeof first
  await f.sessions.waitForIdle(group.session_id)
  assert.notEqual(first.session_id, group.session_id)
  catalog.character = 4
  const switched = await f.bridge.submit({ ...f.input, binding_id: randomUUID(), character_id: 4,
    message_id: 'native-3', text: '换助手后的合成问题' }) as typeof first
  await f.sessions.waitForIdle(switched.session_id)
  assert.notEqual(first.session_id, switched.session_id)
  assert.equal(withAccount(f.account, () => f.repository.read(first.session_id)).sourceChannel, 'douyin')
  assert.equal((withAccount(f.account, () => f.repository.read(switched.session_id)).participants[0] as { actorId: number }).actorId, 4)
  assert.doesNotMatch(JSON.stringify(f.model.requests[2]), /第一个合成问题|合成助手的回答一/)
  assert.match(JSON.stringify(f.model.requests[0]), /当前通过抖音/)
  assert.equal(f.model.requests.length, 3)
  const permissions = new PermissionService(f.database, f.repository.events); permissions.setMode('takeover')
  await withAccount(f.account, () => permissions.request({ sessionId: first.session_id, turnId: randomUUID(), callId: 'synthetic',
    signal: new AbortController().signal }, 'workspace.read', 'synthetic.txt', {}))
})

test('native HTTP authenticates body/path/scope and rejects browsers and replayed signatures', async t => {
  const f = await fixture(); t.after(f.close)
  const http = new DouyinChannelHttp('mon', f.bridge)
  const server = createServer((request, response) => { if (!http.handle(request, response)) response.writeHead(404).end() })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await http.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const route = '/internal/channels/douyin/status', body = Buffer.from(JSON.stringify({ user_id: '7', account_id: '100', kind: 'private', target_id: '200', input_id: randomUUID() }))
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID()
  const headers = { 'content-type': 'application/json', 'x-mon-service-id': 'douyinbot', 'x-mon-service-scope': 'douyin:submit',
    'x-mon-service-timestamp': timestamp, 'x-mon-service-nonce': nonce,
    'x-mon-service-signature': serviceSignature(f.identity.secret, 'douyinbot', 'douyin:submit', timestamp, nonce, route, body) }
  assert.equal((await fetch(origin + route, { method: 'POST', body, headers: { ...headers, origin } })).status, 403)
  assert.equal((await fetch(origin + route, { method: 'POST', body: Buffer.from('{}'), headers })).status, 401)
  assert.equal((await fetch(origin + route, { method: 'POST', body, headers })).status, 400)
  assert.equal((await fetch(origin + route, { method: 'POST', body, headers })).status, 401)
})
