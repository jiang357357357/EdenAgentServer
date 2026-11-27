import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import test, { type TestContext } from 'node:test'
import { WebSocket } from 'ws'
import { streamCompactionCapability, tokenProtocolPrefix, websocketProtocol } from '@eden/api'
import type { SessionEvent } from '@eden/api'
import { loadConfig } from '../../../src/bootstrap/config.ts'
import { startServer } from '../../../src/bootstrap/container.ts'
import { InputRepository } from '../../../src/modules/sessions/input/input-repository.ts'
import { mobileEventKinds } from '../../../src/transport/http/mobile-messages.ts'

async function fixture(t: TestContext) {
  const directory = await mkdtemp(path.join(tmpdir(), 'eden-stream-retention-'))
  const config = loadConfig({ EDEN_AGENT_DATA_ROOT: directory, EDEN_AGENT_PORT: '0' })
  let server = await startServer(config)
  const sockets = new Set<WebSocket>()
  t.after(async () => {
    for (const socket of sockets) socket.terminate()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  })
  const connect = async (sessionId: string, afterSeq: string, supportsCompaction = true) => {
    const socket = new WebSocket(`ws://127.0.0.1:${server.port}/rpc`, [websocketProtocol, tokenProtocolPrefix + config.token])
    sockets.add(socket); socket.once('close', () => sockets.delete(socket))
    const events: SessionEvent[] = []
    socket.on('message', raw => {
      const packet = JSON.parse(String(raw))
      if (packet.method === 'session.event') events.push(packet.params)
    })
    await once(socket, 'open')
    const request = <T>(method: string, params: unknown) => new Promise<T>((resolve, reject) => {
      const id = randomUUID()
      const receive = (raw: Buffer) => {
        const response = JSON.parse(String(raw))
        if (response.id !== id) return
        clearTimeout(timer); socket.off('message', receive)
        if (response.error) reject(new Error(response.error.message))
        else resolve(response.result)
      }
      const timer = setTimeout(() => { socket.off('message', receive); reject(new Error(`RPC timeout: ${method}`)) }, 5000)
      socket.on('message', receive)
      socket.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
    })
    await request('initialize', { protocolVersion: 2, runtimeOrigin: 'local', clientName: 'retention-test', clientVersion: '1',
      capabilities: supportsCompaction ? [streamCompactionCapability] : [], sessionId, afterSeq })
    return { events, request, close: () => socket.terminate() }
  }
  return { connect, get repository() { return server.sessions.repository }, async restart() {
    await server.close()
    server = await startServer(config)
  } }
}

async function until(predicate: () => boolean, message: string) {
  for (let index = 0; index < 250; index++) { if (predicate()) return; await delay(15) }
  assert.fail(message)
}

const message = (text: string) => ({ role: 'assistant', content: [{ type: 'text', text }] })
const update = (messageId: string, text: string) => ({ messageId, message: message(text),
  assistantMessageEvent: { type: 'text_delta', delta: '字', partial: message(text) } })

test('live delivery, draft refresh and replay across retired ranges use real SQLite and WebSockets', async t => {
  const f = await fixture(t), { events, database } = f.repository
  const session = f.repository.create('Streaming'), input = new InputRepository(database, events)
  const { turnId } = input.enqueue(session.id, 'write a draft', randomUUID())
  const claimed = input.claim(session.id)!
  const messageId = randomUUID(), append = (kind: string, payload: Parameters<typeof events.append>[3]) => events.append(session.id, turnId, kind, payload)
  const start = append('agent.message_start', { messageId, message: message('') })
  const live = await f.connect(session.id, start.seq)
  const first = append('agent.message_update', update(messageId, '字'))
  await until(() => live.events.some(event => event.id === first.id), 'live update did not arrive')
  live.close()
  const tool = append('operation.completed', { callId: 'once', result: 'durable receipt' })
  for (let index = 2; index <= 270; index++) append('agent.message_update', update(messageId, '字'.repeat(index)))
  const last = String(events.latestSequence(session.id))
  const count = () => Number(database.connection.prepare("SELECT count(*) AS n FROM events WHERE session_id=? AND kind='agent.message_update'").get(session.id)?.n)
  assert.ok(count() < 25, 'rolling checkpoints retire older payloads before the turn ends')
  const resumed = await f.connect(session.id, first.seq)
  await until(() => resumed.events.some(event => event.seq === last), 'reconnect did not reach current draft')
  assert.ok(resumed.events.some(event => event.eventType === 'stream.compacted' && BigInt(event.seq) > BigInt(first.seq) + 1n))
  const draft = await resumed.request<{ items: SessionEvent[] }>('message.list', { sessionId: session.id })
  assert.deepEqual(draft.items.map(event => event.seq), [last])
  assert.match(JSON.stringify(draft.items), new RegExp('字'.repeat(270)))
  const final = append('agent.message_end', { messageId, message: message('完整答复') })
  input.finish(claimed)
  await until(() => resumed.events.some(event => event.eventType === 'turn.completed'), 'live terminal state did not arrive')
  assert.equal(count(), 0)

  const modern = await f.connect(session.id, first.seq)
  const legacy = await f.connect(session.id, first.seq, false)
  await until(() => [modern, legacy].every(client => client.events.some(event => event.eventType === 'turn.completed')), 'replay did not reach terminal state')
  assert.deepEqual(modern.events.filter(event => ['operation.completed', 'agent.message_end'].includes(event.eventType)).map(event => event.id), [tool.id, final.id])
  assert.ok(modern.events.length < 10)
  assert.deepEqual(legacy.events.map(event => event.seq), legacy.events.map((_, index) => String(BigInt(first.seq) + BigInt(index) + 1n)))
  assert.ok(legacy.events.some(event => event.id === final.id))
  assert.deepEqual((await modern.request<{ items: SessionEvent[] }>('message.list', { sessionId: session.id })).items.map(event => event.id), [final.id])
  const mobile = events.projectionBatch(session.id, first.seq, mobileEventKinds)
  assert.deepEqual(mobile.events.map(event => event.id), [final.id])
  assert.equal(mobile.throughSeq, String(events.latestSequence(session.id)))
})

test('restart finalizes an interrupted turn while preserving exactly the latest independently readable draft', async t => {
  const f = await fixture(t), session = f.repository.create('Interrupted streaming')
  const input = new InputRepository(f.repository.database, f.repository.events)
  const { turnId } = input.enqueue(session.id, 'draft then restart', randomUUID())
  input.claim(session.id)
  const messageId = randomUUID(), begin = f.repository.events.append(session.id, turnId, 'agent.message_start', { messageId, message: message('') })
  for (let index = 1000; index < 1005; index++) f.repository.events.append(session.id, turnId, 'agent.message_update', update(messageId, '字'.repeat(index)))
  await f.restart()
  const peer = await f.connect(session.id, begin.seq)
  await until(() => peer.events.some(event => event.eventType === 'input.interrupted'), 'the interrupted turn was not restored')
  const latest = peer.events.filter(event => event.eventType === 'agent.message_update')
  assert.equal(latest.length, 1)
  assert.deepEqual(latest[0]?.payload, update(messageId, '字'.repeat(1004)))
  const draft = await peer.request<{ items: SessionEvent[] }>('message.list', { sessionId: session.id })
  assert.equal(draft.items[0]?.id, latest[0]?.id)
  const mobile = f.repository.events.projectionBatch(session.id, begin.seq, mobileEventKinds)
  assert.deepEqual(mobile.events.map(event => event.id), [latest[0]?.id])
})
