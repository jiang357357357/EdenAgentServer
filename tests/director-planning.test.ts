import assert from 'node:assert/strict'
import { test } from 'node:test'
import { randomUUID } from 'node:crypto'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { SessionRepository } from '../src/modules/sessions/index.ts'
import { CompanionTurnCoordinator, DirectorRunRepository } from '../src/modules/director/index.ts'
import { candidates, prioritizeInvitation } from '../src/modules/director/addressing.ts'

const actors = ['甲', '乙', '丙', '丁'].map((actorName, actorId) => ({ actorName, actorId, characterName: '', signature: '' }))

test('candidate selection rotates through the full roster and respects explicit requests', () => {
  assert.deepEqual(candidates(actors, '乙、甲说一下', []).actors, [actors[1], actors[0]])
  assert.deepEqual(candidates(actors, '乙、甲分别回答', []).actors, [actors[1], actors[0]])
  assert.deepEqual(candidates(actors, '早', [{ role: 'assistant', actorId: 0 }]).actors, [...actors.slice(1), actors[0]])
  assert.deepEqual(candidates(actors, '大家都说说', []).actors, actors)
})

test('greetings do not force anyone to speak', () => {
  for (const text of ['下午好', '早呀！', '大家下午好', '各位，早安！', '你们好', '大家好呀']) {
    assert.equal(candidates(actors, text, []).required, false)
  }
  assert.deepEqual(candidates(actors, '乙下午好', []).actors, [actors[1]])
  assert.deepEqual(candidates(actors, '大家下午好，都别回复', []).actors, [])
})

async function fixture(one: string[], two: string[], text = '你们怎么看？', ...others: string[][]) {
  const first = await recordedModel(one.map(text => ({ text })))
  const second = await recordedModel(two.map(text => ({ text })))
  const db = new EdenDatabase(':memory:', 'mon')
  const sessions = new SessionRepository(db, 'mon')
  const runs = new DirectorRunRepository(sessions)
  const coordinator = new CompanionTurnCoordinator(sessions, runs, undefined, undefined, () => 0.5)
  const sessionId = sessions.create('自主参与').id
  const models = [first, second, ...await Promise.all(others.map(lines => recordedModel(lines.map(text => ({ text })))))]
  const input = { id: randomUUID(), sessionId, turnId: randomUUID(), text, state: 'running' }
  const execute = (hasQueuedInput = () => false) => coordinator.execute({ input, hasQueuedInput, participants: actors.slice(0, models.length),
    actorModels: new Map(models.map((model, i) => [String(i), model.config])), tools: () => [], signal: new AbortController().signal })
  return { first, second, execute, db, messages: () => sessions.events.messages(sessionId, undefined, 100).items,
    async close() { await coordinator.close(); db.close(); await Promise.all(models.map(model => model.close())) } }
}

test('only the fourth member chooses to answer a group greeting', async () => {
  const f = await fixture(['wait'], ['wait'], '大家下午好', ['wait'], ['reply', 'FOURTH'])
  try {
    assert.deepEqual((await f.execute())?.beats.map(beat => beat.actorId), [3])
  } finally { await f.close() }
})

test('a peer can invite a previous speaker to decide again with the latest context', async () => {
  const f = await fixture(['reply', 'FIRST', 'reply', 'RETURN'], ['reply', '甲，你怎么看？'], '下午好')
  try {
    const run = await f.execute()
    assert.deepEqual(run?.beats.map(beat => beat.actorId), [0, 1, 0])
    assert.match(JSON.stringify(f.first.requests[2]), /你怎么看/)
    assert.equal(f.messages().length, 4)
  } finally { await f.close() }
})

test('all actors may wait without manufacturing an assistant reply', async () => {
  const f = await fixture(['wait'], ['wait'])
  try {
    assert.equal(await f.execute(), undefined)
    assert.equal(f.messages().length, 1)
  } finally { await f.close() }
})

test('later candidate sees the actual reply before deciding to wait', async () => {
  const f = await fixture(['reply', 'PUBLIC_ANSWER'], ['wait'])
  try {
    assert.equal((await f.execute())?.beats.length, 1)
    assert.match(JSON.stringify(f.second.requests[0]), /PUBLIC_ANSWER/)
    assert.equal(f.messages().length, 2)
  } finally { await f.close() }
})

test('invalid decision falls back once and does not invite duplicate replies', async () => {
  const f = await fixture(['bad', 'PUBLIC_ANSWER'], ['bad'])
  try {
    assert.equal((await f.execute())?.beats.length, 1)
    assert.equal(f.second.requests.length, 1)
  } finally { await f.close() }
})

test('failed request persistence prevents remote calls', async () => {
  const f = await fixture(['reply'], ['reply'])
  try {
    f.db.connection.exec("CREATE TRIGGER reject_request BEFORE INSERT ON events WHEN NEW.kind='companion.participation.request' BEGIN SELECT RAISE(ABORT, 'disk failure'); END")
    await assert.rejects(f.execute(), /disk failure/)
    assert.equal(f.first.requests.length, 0)
  } finally { await f.close() }
})

test('optional follow-ups yield to new queued input', async () => {
  const f = await fixture(['reply', 'PUBLIC_ANSWER'], ['reply'])
  try {
    assert.equal((await f.execute(() => true))?.beats.length, 1)
    assert.equal(f.second.requests.length, 0)
  } finally { await f.close() }
})

test('a public invitation changes priority within the remaining candidates', () => {
  const remaining = actors.slice(1, 3)
  prioritizeInvitation(remaining, [{ role: 'assistant', text: '丙，你怎么看？' }])
  assert.deepEqual(remaining, [actors[2], actors[1]])
  prioritizeInvitation(remaining, [{ role: 'assistant', text: '丁，你呢？' }])
  assert.deepEqual(remaining, [actors[2], actors[1]])
})

test('voluntary reply is decided after the preceding answer and runs once', async () => {
  const f = await fixture(['reply', 'FIRST_PUBLIC'], ['reply', 'SECOND_PUBLIC'])
  try {
    const run = await f.execute()
    assert.deepEqual(run?.completedBeatIndexes, [0, 1])
    assert.match(JSON.stringify(f.second.requests[0]), /FIRST_PUBLIC/)
    assert.equal(f.second.requests.length, 2)
    assert.equal(f.messages().length, 3)
  } finally { await f.close() }
})

test('negative directives, exclusive calls and quoted names do not force bystanders to speak', () => {
  const people = ['小岚', '小禾', '小溪'].map((actorName, i) => ({ ...actors[i]!, actorName }))
  const select = (text: string) => candidates(people, text, [])
  for (const text of ['小岚先别回答，只请小禾说一个颜色。', '小岚先别说，小禾来回答', '小岚和小溪不用回复，让小禾来',
    '只要小禾回答，其他人不用回答', '小禾，请点评“小岚，回答我”这句话']) {
    assert.deepEqual(select(text).actors, [people[1]], text)
  }
  assert.deepEqual(select('小岚，先别回答，其他人都说说').actors, people.slice(1))
  assert.deepEqual(select('小岚，先不要回复。').actors, [])
  assert.deepEqual(select('这条消息请保持安静，谁都不用回复。').actors, [])
  assert.equal(select('我昨天听小岚讲故事。').required, false)
  assert.equal(select('小岚说小禾今天不在。').required, false)
  assert.equal(select('解释一下“大家都别回答”的意思').required, false)
  assert.equal(select('只要一个人回答数字就好。').singleReply, true)
})
