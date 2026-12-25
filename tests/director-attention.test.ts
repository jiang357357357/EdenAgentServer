import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Attention, planningBudget } from '../src/modules/director/attention.ts'
import { parseDecision } from '../src/modules/director/participation.ts'
import { publicMessage } from '../src/modules/sessions/history/public-message.ts'

const actor = (actorName: string) => ({ actorName, actorId: actorName, characterName: '', signature: '' })
const a = actor('小雨'), b = actor('小风')
const open = new AbortController().signal
const idle = () => false
const message = (text: string) => ({ role: 'assistant', text })

test('only bounded explicit waits arm a timer', () => {
  assert.equal(parseDecision('wait 2'), 2)
  for (const word of ['wait 0', 'wait 6', 'wait 1.2', 'reply please']) assert.equal(parseDecision(word), 'invalid')
})

test('timed silence wakes once and cannot perpetually renew itself', async () => {
  const attention = new Attention([a], [])
  await attention.next(open, idle, 0)
  attention.defer(a, 1)
  assert.equal((await attention.next(open, idle, 0))?.trigger, 'timer')
  attention.defer(a, 1)
  assert.equal(await attention.next(open, idle, 0), undefined)
})

test('queued input and cancellation interrupt a waiting actor', async () => {
  const attention = new Attention([a], [])
  await attention.next(open, idle, 0)
  attention.defer(a, 5)
  let checks = 0
  assert.equal(await attention.next(open, () => ++checks > 1, 0), undefined)
  const controller = new AbortController()
  const pending = attention.next(controller.signal, idle, 0)
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
})

test('peer speech wakes a delayed listener and a speaker can follow the response', async () => {
  const attention = new Attention([a, b], [], () => 0.5)
  await attention.next(open, idle, 0)
  attention.defer(a, 5)
  await attention.next(open, idle, 0)
  attention.follow(b)
  attention.afterReply(b, [message('我有个想法')])
  assert.deepEqual(await attention.next(open, idle, 1), { actor: a, trigger: 'peer', ownReplies: 0 })
  attention.afterReply(a, [message('想听听看')])
  assert.deepEqual(await attention.next(open, idle, 2), { actor: b, trigger: 'peer', ownReplies: 1 })
  assert.equal(await attention.next(open, idle, 2), undefined)
})

test('recent activity reduces optional checks but a peer invitation bypasses sampling', async () => {
  const recent = publicMessage({ message: { role: 'assistant', content: 'hi', speaker: { actorId: a.actorId } } })
  for (const invited of [false, true]) {
    const attention = new Attention([a, b], [recent], () => 0.5)
    assert.equal((await attention.next(open, idle, 0))?.actor, b)
    attention.afterReply(b, [message(invited ? '小雨，你觉得呢？' : '上周小雨说过。')])
    assert.equal((await attention.next(open, idle, 1))?.actor, invited ? a : undefined)
  }
})

test('repeated mutual invitations exhaust planning budget', async () => {
  const attention = new Attention([a, b], [], () => 0.5)
  for (let i = 0; i < planningBudget(2); i++) {
    const speaker = (await attention.next(open, idle, i))!.actor
    attention.afterReply(speaker, [message((speaker === a ? b : a).actorName + '，你呢？')])
  }
  assert.equal(await attention.next(open, idle, planningBudget(2)), undefined)
})
