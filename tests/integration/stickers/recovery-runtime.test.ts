import assert from 'node:assert/strict'
import test from 'node:test'
import { randomUUID } from 'node:crypto'
import { recordedModel } from '@eden/runtime-pi/testing'
import type { JsonValue } from '@eden/api'
import { toJson } from '@eden/api'
import { channelTaskState } from '../../../src/modules/sessions/turn/channel-task-state.ts'
import { restoreTurnInputContext } from '../../../src/foundation/turn-input-context.ts'
import { stickerFixture } from './fixture.ts'
import { DouyinToolClient } from '../../../src/modules/douyin-channel/index.ts'

test('repeated native failures stop before refetching the same sticker under another alias or ID', { timeout: 30000 }, async t => {
  const f = await stickerFixture('douyin'); t.after(f.close); f.inputs.finish(f.input); f.image(Buffer.from('invalid image'))
  const model = await recordedModel([{ tool: 'send_character_sticker', input: { sticker: '开心' } }, { tool: 'send_character_sticker', input: { sticker: '1' } },
    { tool: 'send_character_sticker', input: { sticker: '笑笑' } }, { text: '这张表情暂时无法发送。' },
    { tool: 'send_character_sticker', input: { sticker: '1' } }, { text: '已发送。' }])
  t.after(() => model.close()); t.mock.method(f.models, 'resolve', () => model.config)
  f.sessions.start(f.session.id, '发一下')
  await f.sessions.waitForIdle(f.session.id)
  assert.equal(f.requests.filter(r => r.path === '/image.gif').length, 1)
  assert.equal(f.mediaUploads.length, 0); assert.equal(f.mediaSends.length, 0)
  const operations = f.database.connection.prepare("SELECT result_json FROM tool_operations WHERE tool_name='send_character_sticker' ORDER BY created_at").all()
  assert.equal(operations.length, 3); assert.match(String(operations[1]!.result_json), /停止重复尝试/)
  assert.match(JSON.stringify(model.requests[0]!.messages), /不自行启动 HTTP 服务/)
  f.image(Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64'), 'image/gif')
  f.sessions.start(f.session.id, '修好了，再发一次')
  await f.sessions.waitForIdle(f.session.id)
  assert.equal(f.mediaSends.length, 1, 'a fresh user turn can retry after the resource is fixed')
})

for (const state of ['unknown', 'pending'] as const) test(`${state} sends cannot be retried under a new tool-call ID in the same turn`, { timeout: 30000 }, async t => {
  const f = await stickerFixture('douyin'); t.after(f.close); f.inputs.finish(f.input); f.status(state)
  if (state === 'pending') t.mock.method(DouyinToolClient.prototype, 'settle', async (_origin: Parameters<DouyinToolClient['settle']>[0], receipt: Parameters<DouyinToolClient['settle']>[1]) => receipt)
  const model = await recordedModel([{ tool: 'send_character_sticker', input: { sticker: '1' } }, { tool: 'send_character_sticker', input: { sticker: '高兴' } }, { text: '发送结果待核对。' }])
  t.after(() => model.close()); t.mock.method(f.models, 'resolve', () => model.config)
  f.sessions.start(f.session.id, '发个表情')
  await f.sessions.waitForIdle(f.session.id)
  assert.equal(f.mediaSends.length, 1); assert.equal(f.mediaUploads.length, 1)
  assert.equal(f.database.connection.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='character.sticker.sent'").get()!.n, 0)
  assert.match(String(f.database.connection.prepare("SELECT result_json FROM tool_operations WHERE tool_name='send_character_sticker' AND state='failed'").get()!.result_json), /核对原操作/)
})

test('fresh cancelled-media state reaches the actual model request without replaying old tools or rewriting history', { timeout: 30000 }, async t => {
  const f = await stickerFixture('douyin'); t.after(f.close); f.inputs.finish(f.input)
  const original = f.input.metadata as Record<string, JsonValue>, channel = original.channelContext as Record<string, JsonValue>
  const old = f.inputs.enqueue(f.session.id, 'old-untrusted-text-do-not-echo', randomUUID(), toJson({ ...original, channelContext: { ...channel, video: true } }))
  const video = f.inputs.claim(f.session.id)!; f.inputs.cancelInput(f.session.id, old.inputId); f.inputs.finish(video, undefined, true)
  const model = await recordedModel([{ text: '你好。' }]); t.after(() => model.close()); t.mock.method(f.models, 'resolve', () => model.config)
  const current = f.sessions.start(f.session.id, '聊点别的', randomUUID(), undefined, 'prompt', restoreTurnInputContext(original))
  await f.sessions.waitForIdle(f.session.id)
  const request = JSON.stringify(model.requests[0]!.messages)
  assert.match(request, /task_state/); assert.match(request, /cancelled/); assert.match(request, /otherEarlierActiveRequests/)
  assert.match(request, /不把取消原因编成/); assert.doesNotMatch(request, /old-untrusted-text-do-not-echo/)
  assert.equal(f.database.connection.prepare('SELECT state FROM inputs WHERE id=?').get(old.inputId)!.state, 'cancelled')
  assert.equal(f.database.connection.prepare('SELECT state FROM inputs WHERE id=?').get(current.inputId)!.state, 'completed')
  assert.equal(f.database.connection.prepare('SELECT COUNT(*) AS n FROM tool_operations').get()!.n, 0)
})

test('host task facts omit other group senders and do not modify the accepted input metadata', async t => {
  const f = await stickerFixture('douyin-group'); t.after(f.close); f.inputs.finish(f.input)
  const original = f.input.metadata as Record<string, JsonValue>, channel = original.channelContext as Record<string, JsonValue>
  f.inputs.enqueue(f.session.id, 'other member', randomUUID(), toJson({ ...original, channelContext: { ...channel, senderId: 'other', video: true } }))
  const other = f.inputs.claim(f.session.id)!; f.inputs.finish(other)
  f.inputs.enqueue(f.session.id, 'current member', randomUUID(), toJson({ ...original, attachments: [] }))
  const current = f.inputs.claim(f.session.id)!, unchanged = JSON.stringify(current.metadata)
  const facts = channelTaskState(f.database, current) as Record<string, any>
  assert.equal(facts.channelContext.task_state.recentMedia.some((m: { kind: string }) => m.kind === 'video'), false)
  assert.equal(JSON.stringify(current.metadata), unchanged)
  f.inputs.finish(current)
})
