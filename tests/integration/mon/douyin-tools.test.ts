import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { WorkspaceService } from '../../../src/modules/workspace/index.ts'
import { BlobService, BlobRepository } from '../../../src/modules/blobs/index.ts'
import { douyinTools } from '../../../src/modules/douyin-channel/index.ts'
import { modelTool } from '../../../src/modules/tool-results/index.ts'
import { SessionCapabilities } from '../../../src/modules/capabilities/index.ts'
import { SkillRepository, SkillService, builtinSkillSnapshots, skillTools } from '../../../src/modules/skills/index.ts'

async function fixture() {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'eden-douyin-tools-'))
  const database = new EdenDatabase(':memory:', 'mon'), sessions = new SessionRepository(database, 'mon')
  const session = sessions.create('Douyin tools', [{ actorId: 1, characterId: 2 }], null, { purpose: 'user_chat', sourceChannel: 'douyin' })
  const binding = randomUUID(), turnId = randomUUID(), uploads: Buffer[] = [], sends: Record<string, unknown>[] = [], reads: string[] = []
  const works: { route: string; body: Record<string, unknown> }[] = []
  database.connection.prepare('INSERT INTO douyin_conversations VALUES(?,?,?,?,?,?)').run('7', '100', 'private', '200', binding, session.id)
  const permissions = new PermissionService(database, sessions.events); permissions.setMode('takeover')
  const workspace = new WorkspaceService(database, []); workspace.switch(directory)
  const blobs = new BlobService(path.join(directory, 'blobs'), new BlobRepository(database))
  let revision = binding, uncertain = false
  const asset = randomUUID(), operation = randomUUID()
  const server = createServer(async (request, response) => {
    if (request.url === '/') { response.setHeader('Set-Cookie', 'eden_douyin=synthetic_secret; HttpOnly'); response.end(); return }
    assert.equal(request.headers.cookie, 'eden_douyin=synthetic_secret')
    assert.equal(request.headers['x-douyin-account'], '100'); assert.equal(request.headers['x-douyin-binding'], binding)
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/agent-context') { response.end(JSON.stringify({ userId: '7', accountId: '100', revision })); return }
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk))
    const bytes = Buffer.concat(chunks)
    if (request.url?.startsWith('/api/media/upload')) { uploads.push(bytes); response.end(JSON.stringify({ id: asset })); return }
    if (request.url === '/api/send') { sends.push(JSON.parse(bytes.toString())); response.end(JSON.stringify({ id: operation, phase: 'queued' })); return }
    if (request.url === '/api/web/reaction' || request.url === '/api/web/comments') {
      works.push({ route: request.url, body: JSON.parse(bytes.toString()) }); response.end(JSON.stringify({ id: operation, phase: 'queued' })); return
    }
    if (request.url?.startsWith('/api/operations/status')) { response.end(JSON.stringify({ id: operation, phase: 'completed',
      businessStatus: uncertain ? 'uncertain' : 'succeeded', confirmed: !uncertain })); return }
    reads.push(request.url!); response.end(JSON.stringify({ contacts: [] }))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  await mkdir(path.join(directory, 'DLC', 'DouyinBot'), { recursive: true })
  await writeFile(path.join(directory, 'DLC', 'DouyinBot', '.monconfig'), JSON.stringify({ server: { port } }))
  const tools = douyinTools(database, sessions, permissions, workspace, session.id, turnId, directory, blobs).map(modelTool)
  const call = async (name: string, input: Record<string, unknown>, callId = randomUUID()) => {
    const tool = tools.find(tool => tool.name === name)!
    return tool.modelResult!(await tool.execute(input, { callId, signal: new AbortController().signal }), input)
  }
  return { directory, database, blobs, uploads, sends, reads, works, call, tools, sessions, session, turnId, permissions,
    revoke() { revision = randomUUID() }, unknown() { uncertain = true },
    async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); database.close(); await rm(directory, { recursive: true, force: true }) } }
}

test('a Douyin session registers four native tools independently of its instruction guide', async t => {
  const f = await fixture(); t.after(f.close)
  const skills = new SkillRepository(f.database, undefined, undefined, undefined, undefined, undefined, builtinSkillSnapshots)
  const service = new SkillService(skills)
  const { id } = f.session, profile = 'user_chat'
  const definitions = () => [...f.tools, ...skillTools(service, f.permissions, id, f.turnId, { profile, sourceChannel: 'douyin' }, () => scope.skillCapabilities(service.codeToolsAvailable), {
    load: (name, expected) => scope.loadSkill(name, expected), unload: name => scope.unloadSkill(name),
  })]
  const scope: SessionCapabilities = new SessionCapabilities(f.database, f.sessions.events, skills,
    () => ({ sessionId: id, owner: '', profile, workspaceRoot: f.directory, sourceChannel: 'douyin' }), definitions)
  const context = { callId: randomUUID(), signal: new AbortController().signal }
  const registry = scope.registry()
  const list = await registry.find('list_skills').execute({}, context) as { name: string; available: boolean }[]
  assert.equal(list.find(skill => skill.name === 'douyin')?.available, true)
  const loaded = await registry.find('load_skill').execute({ name: 'douyin' }, context) as {
    content: string; tools: string[]; missingTools: string[]; loaded: { tools: { id: string }[] }
  }
  const names = ['douyin_query', 'douyin_execute', 'send_douyin_file', 'send_douyin_blob']
  assert.equal(skills.read('douyin').displayName, '抖音')
  assert.deepEqual(loaded.tools, [])
  assert.deepEqual(loaded.missingTools, [])
  assert.deepEqual(loaded.loaded.tools, [])
  for (const name of names) {
    assert.ok(loaded.content.includes(name))
    assert.equal(registry.find(name).identity, `builtin:${name}`)
  }
  skills.enable('douyin', false)
  for (const name of names) assert.equal(scope.registry().find(name).identity, `builtin:${name}`)
  await assert.rejects(scope.registry().find('load_skill').execute({ name: 'douyin' }, context), /不可由模型调用/)
  for (const action of ['comments', 'like_video', 'favorite_video', 'share_video', 'comment_video', 'operation_status'])
    assert.ok(loaded.content.includes(action))
  assert.deepEqual(f.works, [])
  assert.deepEqual(f.sends, [])
})

test('native tools deliver real workspace bytes and account blobs, preserve upload identity and return platform uncertainty', { timeout: 20000 }, async t => {
  const f = await fixture(); t.after(f.close)
  const bytes = Buffer.from('synthetic binary\x00\xff')
  await writeFile(path.join(f.directory, 'report.txt'), bytes)
  const callId = randomUUID(), result = await f.call('send_douyin_file', { path: 'report.txt' }, callId)
  assert.equal((result as { confirmed: boolean }).confirmed, true); assert.deepEqual(f.uploads[0], bytes)
  assert.equal(f.sends[0]!.targetId, '200'); assert.equal(f.sends[0]!.format, 'file')
  await f.call('send_douyin_file', { path: 'report.txt' }, callId)
  assert.equal(f.uploads.length, 1); assert.equal(f.sends[0]!.operationId, f.sends[1]!.operationId)
  await assert.rejects(f.call('send_douyin_file', { path: 'report.txt', targetId: '999' }, callId), /替换文件或目标/)
  await assert.rejects(f.call('send_douyin_file', { path: '../outside.txt' }), /工作目录/)
  const image = Buffer.from('synthetic image'), blob = await f.blobs.put(image, 'image/png')
  f.unknown(); const unknown = await f.call('send_douyin_blob', { blobId: blob.id })
  assert.deepEqual(f.uploads[1], image); assert.equal(f.sends[2]!.format, 'image')
  assert.equal((unknown as { businessStatus: string }).businessStatus, 'uncertain')
  assert.doesNotMatch(JSON.stringify(unknown), /synthetic_secret|Cookie/)
  await assert.rejects(f.call('send_douyin_blob', { blobId: randomUUID() }), /Blob not found/)
  assert.equal(f.sends.length, 3)
})

test('platform query and action tools revalidate the assistant before every service mutation', async t => {
  const f = await fixture(); t.after(f.close)
  await f.call('douyin_query', { action: 'contacts' }); assert.deepEqual(f.reads, ['/api/contacts'])
  await f.call('douyin_execute', { action: 'send_message', kind: 'stranger', text: 'isolated text' })
  assert.equal(f.sends[0]!.text, 'isolated text'); assert.equal(f.sends[0]!.targetId, '200')
  assert.equal(f.sends[0]!.kind, 'private')
  f.revoke()
  await assert.rejects(f.call('douyin_execute', { action: 'send_message', text: 'must not send' }), /不再属于/)
  assert.equal(f.sends.length, 1)
})

test('work tools use exact IDs, explicit desired reactions and the original chat for sharing', async t => {
  const f = await fixture(); t.after(f.close)
  await f.call('douyin_query', { action: 'comments', workId: '7001', count: 8 })
  await f.call('douyin_execute', { action: 'like_video', workId: '7001' })
  await f.call('douyin_execute', { action: 'favorite_video', workId: '7001', enabled: false })
  await f.call('douyin_execute', { action: 'share_video', workId: '7001' })
  assert.deepEqual(f.works.map(({ route, body: { operationId: _id, ...body } }) => ({ route, body })), [
    { route: '/api/web/comments', body: { workId: '7001', count: 8 } },
    { route: '/api/web/reaction', body: { workId: '7001', reaction: 'like', enabled: true } },
    { route: '/api/web/reaction', body: { workId: '7001', reaction: 'favorite', enabled: false } },
  ])
  assert.deepEqual({ kind: f.sends[0]?.kind, target: f.sends[0]?.targetId, format: f.sends[0]?.format, workId: f.sends[0]?.workId },
    { kind: 'private', target: '200', format: 'share', workId: '7001' })
})
