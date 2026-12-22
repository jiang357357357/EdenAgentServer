import { CUA_DESKTOP_GRANT } from '../../../src/model-prompts/cua-tools.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { createServer } from 'node:http'
import { serviceSignature } from '@eden/integrations'
import { VoiceChannelHttp } from '../../../src/transport/http/voice-channel.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { recordedModel } from '@eden/runtime-pi/testing'
import { EdenDatabase } from '@eden/store'
import { SessionRepository, SessionService } from '../../../src/modules/sessions/index.ts'
import type { MonBindingService } from '../../../src/modules/mon/index.ts'
import { withAccount, accountKey } from '../../../src/modules/accounts/index.ts'
import { mockSharedCatalog } from './qq-shared-catalog.ts'
import { VoiceCallService } from '../../../src/modules/voice/call-service.ts'
import { VoiceChannelBridge } from '../../../src/modules/voice/channel.ts'

test('Core voice isolates devices, reuses active sessions, and only reads the final reply', async t => {
  const database = new EdenDatabase(':memory:', 'mon'), repository = new SessionRepository(database, 'mon')
  const model = await recordedModel([{ text: '你好老师' }, { thinking: '不能播报', text: '收到' }, { text: '新通话' }, { text: '另一台设备' }])
  mockSharedCatalog(t, model.config)
  const sessions = new SessionService(repository, model.config)
  const identity = { coreBaseUrl: 'https://fixture.invalid', secret: 'synthetic-voice-secret', userId: '7' }
  const account = { key: accountKey(identity.coreBaseUrl, '7'), coreBaseUrl: identity.coreBaseUrl, userId: '7' }
  const calls = new VoiceCallService(sessions, { resolve: () => model.config, resolveActorModel: () => model.config })
  const approvals = new PermissionService(database, repository.events)
  const bridge = new VoiceChannelBridge(identity, database, sessions, { catalog: async () => {} } as unknown as MonBindingService, calls, approvals)
  t.after(async () => { bridge.close(); calls.close(); await sessions.close(); await model.close(); database.close() })
  const input = { user_id: '7', character_id: 2, device_id: 'dev1', process_id: 1, call_id: randomUUID(), request_id: 'opening' }
  const id = () => String(database.connection.prepare("SELECT session_id FROM voice_channel_sessions WHERE endpoint='esp32:dev1'").get()?.session_id)
  const http = new VoiceChannelHttp('mon', bridge)
  const server = createServer((request, response) => { if (!http.handle(request, response)) response.writeHead(404).end() })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await http.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) })
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  const route = '/internal/channels/voice', body = Buffer.from(JSON.stringify({ ...input, action: 'close' }))
  const timestamp = String(Math.floor(Date.now() / 1000)), nonce = randomUUID()
  const headers = { 'content-type': 'application/json', 'x-mon-service-id': 'moncore', 'x-mon-service-scope': 'voice:submit',
    'x-mon-service-timestamp': timestamp, 'x-mon-service-nonce': nonce,
    'x-mon-service-signature': serviceSignature(identity.secret, 'moncore', 'voice:submit', timestamp, nonce, route, body) }
  assert.equal((await fetch(origin + route, { method: 'POST', body, headers: { ...headers, origin } })).status, 403)
  assert.equal((await fetch(origin + route, { method: 'POST', body: Buffer.from('{}'), headers })).status, 401)
  assert.equal((await fetch(origin + route, { method: 'POST', body, headers })).status, 200)
  assert.equal((await fetch(origin + route, { method: 'POST', body, headers })).status, 401)
  await assert.rejects(bridge.dispatch({ ...input, user_id: '9', action: 'submit' }))
  await bridge.dispatch({ ...input, action: 'submit', suggested_opening: '问候老师' })
  const first = id()
  const deadline = Date.now() + 45000
  while (Date.now() < deadline) {
    if ((await bridge.dispatch({ ...input, action: 'status' })).status !== 'running') break
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  assert.deepEqual(await bridge.dispatch({ ...input, action: 'status' }), { status: 'completed', text: '你好老师' })
  const turn = { ...input, request_id: randomUUID() }
  await bridge.dispatch({ ...turn, action: 'submit', text: '你好' })
  const list = { action: 'list', page: 0, device_id: 'dev1', user_id: '7' }
  const current = await bridge.tasks(list)
  assert.equal(current.count, 1)
  assert.equal((await bridge.tasks({ ...list, device_id: 'other' })).count, 0)
  await assert.rejects(bridge.tasks({ ...list, user_id: '8' }))
  assert.ok('input' in current)
  const turnId = String(database.connection.prepare('SELECT turn_id FROM inputs WHERE id=?').get(String(current.input))?.turn_id)
  const waiting = withAccount(account, () => approvals.request({ sessionId: first, turnId, callId: randomUUID(),
    signal: new AbortController().signal }, 'desktop.control', 'Windows 当前交互桌面', { scope: CUA_DESKTOP_GRANT, task: turnId, foreground: true, actor: 'root' }))
  const pending = await bridge.tasks(list)
  assert.ok('permission' in pending && pending.permission && pending.allow)
  const allow = { ...list, action: 'allow', permission: pending.permission, input: current.input }
  await assert.rejects(bridge.tasks({ ...allow, device_id: 'other' }))
  await bridge.tasks(allow)
  await waiting
  await assert.rejects(bridge.tasks(allow))
  await sessions.waitForIdle(first)
  await assert.rejects(bridge.tasks({ ...list, action: 'stop', input: current.input }))
  assert.deepEqual(await bridge.dispatch({ ...turn, action: 'status' }), { status: 'completed', text: '收到' })
  await withAccount(account, async () => {
    const permissions = new PermissionService(database, repository.events, () => false)
    permissions.setMode('takeover')
    await assert.rejects(permissions.request({ sessionId: first, turnId: randomUUID(), callId: randomUUID(),
      signal: new AbortController().signal }, 'command.execute', 'test', {}), /Permission unavailable/)
  })
  await bridge.dispatch({ ...turn, action: 'close' })
  withAccount(account, () => repository.setArchived(first, true))
  await bridge.dispatch({ ...turn, call_id: randomUUID(), action: 'submit', text: '重新开始' })
  assert.notEqual(id(), first)
  await sessions.waitForIdle(id())
  await bridge.dispatch({ ...turn, device_id: 'dev2', call_id: randomUUID(), action: 'submit', text: '另外' })
  assert.equal(database.connection.prepare('SELECT COUNT(*) AS n FROM voice_channel_sessions').get()?.n, 2)
  const desktop = withAccount(account, () => repository.create('Desktop', [], {}))
  await withAccount(account, async () => {
    const permissions = new PermissionService(database, repository.events, () => false)
    permissions.setMode('takeover')
    await assert.rejects(permissions.request({ sessionId: desktop.id, turnId: randomUUID(), callId: randomUUID(),
      signal: new AbortController().signal }, 'device.control', 'esp32:7:device.set',
      { deviceId: 7, action: 'device.set', setting: 'restart', value: 1 }), /Permission unavailable/)
  })
  const queued = randomUUID()
  database.connection.prepare('INSERT INTO inputs(id,session_id,turn_id,idempotency_key,text,state,created_at) VALUES(?,?,?,?,?,?,?)')
    .run(queued, desktop.id, randomUUID(), randomUUID(), 'private', 'queued', Date.now())
  const snapshot = await bridge.tasks(list)
  assert.ok('input' in snapshot && snapshot.input === queued)
  assert.equal('text' in snapshot, false)
  await bridge.tasks({ ...list, action: 'stop', input: queued })
  assert.equal((await bridge.tasks({ ...list, action: 'watch', input: queued })).state, 'cancelled')
})
