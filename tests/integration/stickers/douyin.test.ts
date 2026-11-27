import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { toJson } from '@eden/api'
import { DouyinToolClient } from '../../../src/modules/douyin-channel/index.ts'
import { privateToolHistoryEntries } from '../../../src/modules/tool-results/index.ts'
import { stickerFixture, gif } from './fixture.ts'

for (const channel of ['douyin', 'douyin-group'] as const) test(`${channel} sends exact sticker GIF bytes to its bound conversation and publishes only one confirmed sticker event`, async t => {
  const f = await stickerFixture(channel); t.after(f.close)
  const tool = f.tool('send_character_sticker'), call = { ...f.context(), callId: 'same-sticker-call' }
  const raw = await tool.execute({ sticker: '高兴' }, call) as any
  assert.equal(raw.channel, 'douyin'); assert.equal(raw.status, 'success')
  assert.equal(f.mediaUploads.length, 1); assert.deepEqual(f.mediaUploads[0], gif)
  assert.equal(f.mediaSends.length, 1)
  assert.equal(f.mediaSends[0]!.format, 'image'); assert.equal(f.mediaSends[0]!.targetId, '200')
  assert.equal(f.mediaSends[0]!.kind, channel === 'douyin-group' ? 'group' : 'private')
  assert.ok(f.requests.some(r => r.path.includes('/api/media/upload?kind=image&name=sticker-1.gif')))
  assert.ok(!f.requests.some(r => r.path.includes('qq_bot')))
  await tool.execute({ sticker: '高兴' }, call)
  assert.equal(f.mediaUploads.length, 1); assert.equal(f.mediaSends.length, 1)
  const events = f.database.connection.prepare("SELECT payload_json FROM events WHERE kind='character.sticker.sent'").all()
  assert.equal(events.length, 1); assert.equal(JSON.parse(String(events[0]!.payload_json)).delivery.operationId, raw.operationId)
  const projected = tool.modelResult!(toJson(raw), {}) as any
  assert.equal(projected.status, 'success'); assert.equal(projected.channel, 'douyin'); assert.equal(projected.operationId, raw.operationId)
  assert.doesNotMatch(JSON.stringify(projected), /platform-message-secret|receipt|sticker_fixture|image_base64/)
  const history = privateToolHistoryEntries([{ message: { role: 'toolResult', toolName: 'send_character_sticker', modelSource: 'builtin',
    toolCallId: 'same-sticker-call', details: raw, content: [{ type: 'text', text: JSON.stringify(raw) }] } }])
  assert.doesNotMatch(JSON.stringify(history), /platform-message-secret|sticker_fixture|receipt/)
  assert.equal(f.requests.find(r => r.path === '/image.gif')!.headers.authorization, undefined)
})

for (const state of ['unknown', 'failed', 'unconfirmed', 'disconnect'] as const) test(`Douyin ${state} cannot produce a sent event, a false success or duplicate platform send`, async t => {
  const f = await stickerFixture('douyin'); t.after(f.close); f.status(state)
  const tool = f.tool('send_character_sticker'), context = { ...f.context(), callId: 'uncertain-sticker' }
  const raw = await tool.execute({ sticker: '1' }, context) as any
  assert.equal(raw.channel, 'douyin'); assert.equal(raw.status, state === 'failed' ? 'failed' : 'unknown')
  await tool.execute({ sticker: '1' }, context)
  assert.equal(f.mediaSends.length, 1)
  assert.equal(f.database.connection.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='character.sticker.sent'").get()!.n, 0)
  assert.equal((tool.modelResult!(toJson(raw), {}) as any).status, raw.status)
})

test('pending Douyin sends retain the operation ID and never publish a sent sticker', async t => {
  const f = await stickerFixture('douyin'); t.after(f.close); f.status('pending')
  t.mock.method(DouyinToolClient.prototype, 'settle', async (_origin: Parameters<DouyinToolClient['settle']>[0], receipt: Parameters<DouyinToolClient['settle']>[1]) => receipt)
  const raw = await f.execute('send_character_sticker', { sticker: '1' }) as any
  assert.equal(raw.status, 'pending'); assert.equal(typeof raw.operationId, 'string')
  assert.equal((f.tool('send_character_sticker').modelResult!(toJson(raw), {}) as any).status, 'pending')
  assert.equal(f.database.connection.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='character.sticker.sent'").get()!.n, 0)
})

test('an offline binding, changed character during image fetch, or changed platform binding after upload prevents sending', async t => {
  for (const point of ['before', 'character', 'after-image', 'after-upload'] as const) {
    const f = await stickerFixture('douyin'); t.after(f.close)
    if (point === 'before') f.revokeDouyin()
    if (point === 'after-image') f.afterImage(() => f.revokeDouyin())
    if (point === 'after-upload') f.afterUpload(() => f.revokeDouyin())
    if (point === 'character') f.afterImage(() => f.database.connection.prepare("UPDATE mon_connections SET core_token='changed'").run())
    await assert.rejects(f.execute('send_character_sticker', { sticker: '1' }), /不再属于|changed/)
    assert.equal(f.mediaSends.length, 0)
  }
})

test('platform permission denial and invalid images stop before upload; caller cannot choose another recipient', async t => {
  const f = await stickerFixture('douyin'); t.after(f.close)
  f.permissions.setMode('restricted')
  const rejected = assert.rejects(f.execute('send_character_sticker', { sticker: '1' }), /Permission denied/)
  for (let i = 0; i < 50 && !f.permissions.list().some(r => r.state === 'pending'); i++) await new Promise(r => setTimeout(r, 5))
  f.permissions.resolve(f.permissions.list().find(r => r.state === 'pending')!.id, true)
  for (let i = 0; i < 50 && !f.permissions.list().some(r => r.state === 'pending' && r.capability === 'douyin.send'); i++) await new Promise(r => setTimeout(r, 5))
  const send = f.permissions.list().find(r => r.state === 'pending')!
  assert.equal(send.capability, 'douyin.send'); f.permissions.resolve(send.id, false); await rejected
  assert.equal(f.mediaUploads.length, 0); assert.equal(f.mediaSends.length, 0)
  f.permissions.setMode('takeover'); f.image(Buffer.from('invalid image bytes'))
  await assert.rejects(f.execute('send_character_sticker', { sticker: '1' }), /signature/)
  await assert.rejects(f.execute('send_character_sticker', { sticker: '1', targetId: '999' }), /Unrecognized|unrecognized/)
  assert.equal(f.mediaUploads.length, 0)
  const cancelled = new AbortController(); cancelled.abort()
  await assert.rejects(f.tool('send_character_sticker').execute({ sticker: '1' }, { callId: randomUUID(), signal: cancelled.signal }), /abort/i)
  assert.equal(f.mediaSends.length, 0)
})
