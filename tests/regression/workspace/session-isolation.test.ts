import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, mkdirSync, realpathSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { EdenDatabase } from '@eden/store'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { WorkspaceService, workspaceTools } from '../../../src/modules/workspace/index.ts'
import { WorkspaceMutationQueue } from '../../../src/modules/workspace/mutation-queue.ts'
import { withAccount, accountKey } from '../../../src/modules/accounts/index.ts'
import { CommandService } from '../../../src/modules/commands/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { workspaceRoutes } from '../../../src/transport/rpc/workspace.routes.ts'
import { ProjectRepository } from '../../../src/modules/projects/index.ts'
import type { SessionService } from '../../../src/modules/sessions/index.ts'

function fixture(t: TestContext) {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'eden-session-workspace-')))
  const folder = (name: string) => { const value = path.join(directory, name); mkdirSync(value); return realpathSync(value) }
  const first = folder('中文 初始'), second = folder('另一项目')
  const database = new EdenDatabase(':memory:', 'local'), sessions = new SessionRepository(database, 'local')
  const workspace = new WorkspaceService(database, [], first)
  const a = sessions.create('A'), b = sessions.create('B')
  t.after(() => { database.close(); rmSync(directory, { recursive: true, force: true }) })
  return { directory, first, second, database, sessions, workspace, a, b }
}

test('session selection persists independently, preserves existing files and never creates session directories', t => {
  const f = fixture(t), a = f.workspace.forSession(f.a.id), b = f.workspace.forSession(f.b.id)
  writeFileSync(path.join(f.first, '原文件.txt'), 'keep')
  const before = readdirSync(f.directory)
  const initialB = b.snapshot()
  a.switch(f.second)
  assert.equal(a.root(), f.second)
  assert.equal(b.root(), f.first)
  assert.equal(f.workspace.root(), f.first)
  assert.deepEqual(b.snapshot(), initialB)
  const restored = new WorkspaceService(f.database, [], f.first)
  assert.equal(restored.forSession(f.a.id).root(), f.second)
  assert.equal(restored.forSession(f.b.id).root(), f.first)
  const newer = f.sessions.create('New session')
  assert.equal(restored.forSession(newer.id).root(), f.first)
  assert.deepEqual(readdirSync(f.directory), before)
  assert.equal(readFileSync(path.join(f.first, '原文件.txt'), 'utf8'), 'keep')
})

test('target session revision rejects stale approvals, including switch away and back, without invalidating other sessions', async t => {
  const f = fixture(t), a = f.workspace.forSession(f.a.id), b = f.workspace.forSession(f.b.id)
  const oldA = a.snapshot(), oldB = b.snapshot()
  a.switch(f.second); a.switch(f.first)
  assert.throws(() => a.assertSnapshot(oldA), /Session workspace changed/)
  assert.doesNotThrow(() => b.assertSnapshot(oldB))
  let ran = false
  await assert.rejects(a.mutateFile(oldA, 'new.txt', new AbortController().signal, async () => { ran = true }), /changed/)
  assert.equal(ran, false)
  assert.deepEqual(new WorkspaceService(f.database, [], f.first).forSession(f.b.id).snapshot(), oldB)
})

test('project moves reject running sessions and invalidate snapshots even for identical paths', async t => {
  const f = fixture(t), a = f.workspace.forSession(f.a.id), b = f.workspace.forSession(f.b.id)
  const project = new ProjectRepository(f.database).create('Same directory', a.root())
  const service = { repository: f.sessions, isRunning: (id: string) => id === f.b.id } as unknown as SessionService
  const move = workspaceRoutes(f.workspace, service, new PermissionService(f.database, f.sessions.events))['project.move_session']!
  const before = a.snapshot(), busy = b.snapshot()
  await assert.rejects(move({ sessionId: f.b.id, expectedProjectId: null, projectId: project.id }), /会话正在运行/)
  assert.deepEqual(b.snapshot(), busy)
  await move({ sessionId: f.a.id, expectedProjectId: null, projectId: project.id })
  assert.throws(() => a.assertSnapshot(before), /Session workspace changed/)
  const inside = a.snapshot()
  await move({ sessionId: f.a.id, expectedProjectId: project.id, projectId: null })
  assert.equal(a.root(), before.root)
  assert.throws(() => a.assertSnapshot(inside), /Session workspace changed/)
})

test('workspace facade rejects foreign and deleted sessions before reading or changing selection', t => {
  const f = fixture(t), origin = 'http://fixture.invalid'
  const account = (userId: string) => ({ userId, coreBaseUrl: origin, key: accountKey(origin, userId) })
  const owner = account('owner'), stranger = account('stranger')
  const session = withAccount(owner, () => f.sessions.create('Private'))
  const scoped = withAccount(owner, () => f.workspace.forSession(session.id))
  assert.throws(() => withAccount(stranger, () => scoped.info()), /不属于当前账号/)
  assert.throws(() => withAccount(stranger, () => scoped.switch(f.second)), /不属于当前账号/)
  assert.equal(withAccount(owner, () => scoped.root()), f.first)
  f.sessions.setStatus(session.id, 'deleted')
  assert.throws(() => scoped.info(), /Session not found/)
})

test('workspace RPC switches idle A while B is active and requires explicit session scope', async t => {
  const f = fixture(t)
  const service = { repository: f.sessions, isRunning: (id: string) => id === f.b.id } as unknown as SessionService
  const permissions = { request: async () => assert.fail('Switching does not request file write access') } as unknown as PermissionService
  const routes = workspaceRoutes(f.workspace, service, permissions)
  await routes['workspace.switch']!({ sessionId: f.a.id, path: f.second })
  assert.equal(f.workspace.forSession(f.a.id).root(), f.second)
  assert.equal(f.workspace.forSession(f.b.id).root(), f.first)
  await assert.rejects(routes['workspace.switch']!({ sessionId: f.b.id, path: f.second }) as Promise<unknown>, /this session/)
  await assert.rejects(routes['workspace.info']!({}) as Promise<unknown>)
})

test('workspace editor RPC requests write access and rejects stale disk revisions while preserving UTF-8 BOM', async t => {
  const f = fixture(t), filename = path.join(f.first, 'workbench.ts')
  const original = '\uFEFFconst value = 1\r\n'
  const updated = '\uFEFFconst value = 2\r\n'
  writeFileSync(filename, original)
  const service = { repository: f.sessions } as unknown as SessionService
  const permissions = new PermissionService(f.database, f.sessions.events)
  permissions.setMode('restricted')
  const pending = () => permissions.list(f.a.id).find(item => item.state === 'pending')!
  const routes = workspaceRoutes(f.workspace, service, permissions)
  const input = { sessionId: f.a.id, path: filename }
  const before = await routes['workspace.read']!(input) as { sha256: string; utf8Bom: boolean; content: string }
  assert.equal(before.content, original.slice(1))
  assert.equal(before.utf8Bom, true)
  const save = { ...input, content: updated, revision: before.sha256 }
  const denied = assert.rejects(routes['workspace.save'](save), /Permission denied: workspace.write/)
  assert.equal(pending().capability, 'workspace.write')
  assert.equal(pending().resource, filename)
  permissions.resolve(pending().id, false)
  await denied
  assert.equal(readFileSync(filename, 'utf8'), original)

  const saveApproved = routes['workspace.save'](save)
  permissions.resolve(pending().id, true)
  const result = await saveApproved as { revision: string }
  assert.notEqual(result.revision, before.sha256)
  assert.equal(readFileSync(filename, 'utf8'), updated)
  const stale = assert.rejects(routes['workspace.save']({ ...save, content: original }), /File changed since it was read/)
  permissions.resolve(pending().id, true)
  await stale
  assert.equal(readFileSync(filename, 'utf8'), updated)
})

test('workspace editor returns metadata before opening a large file and reads UTF-8 pages from one revision', async t => {
  const f = fixture(t)
  const file = 'large.txt', filename = path.join(f.first, file)
  const pageSize = 256 * 1024
  const source = 'a'.repeat(pageSize - 1) + '界' + '\r\n第二行\n'.repeat(160_000)
  writeFileSync(filename, source)
  const permissions = new PermissionService(f.database, f.sessions.events)
  const service = { repository: f.sessions } as unknown as SessionService
  const routes = workspaceRoutes(f.workspace, service, permissions)
  const request = { sessionId: f.a.id, path: file }
  const info = await routes['workspace.read']({ ...request, promptIfLarge: true }) as {
    size: number; requiresConfirmation: boolean; content: string; sha256: string | null
  }
  assert.equal(info.requiresConfirmation, true)
  assert.equal(info.size, Buffer.byteLength(source))
  assert.equal(info.content, '')
  assert.equal(info.sha256, null)

  const read = async (offset: number, revision?: string) => await routes['workspace.read.page']({ ...request, offset,
    ...(revision ? { revision } : {}) }) as { content: string; nextOffset: number | null; revision: string }
  const first = await read(0)
  assert.equal(first.nextOffset, pageSize - 1)
  await assert.rejects(read(pageSize - 1), /original revision/)
  const chunks = [first.content]
  for (let offset: number | null = first.nextOffset; offset !== null;) {
    const page = await read(offset, first.revision)
    chunks.push(page.content)
    offset = page.nextOffset
  }
  assert.equal(chunks.join(''), source)
  writeFileSync(filename, source + 'changed')
  await assert.rejects(read(pageSize - 1, first.revision), /文件已变化/)
})

test('path mutation queue allows disjoint files and roots while preserving overlap order after cancellation', async () => {
  const queue = new WorkspaceMutationQueue(), signal = new AbortController().signal
  let release!: () => void
  const hold = new Promise<void>(resolve => { release = resolve }), seen: string[] = []
  const root = path.resolve('queue-project'), other = path.resolve('other-project')
  const first = queue.run(signal, async () => { seen.push('first'); await hold }, { path: path.join(root, 'a'), kind: 'file' })
  await queue.run(signal, async () => { seen.push('second') }, { path: path.join(root, 'b'), kind: 'file' })
  await queue.run(signal, async () => { seen.push('other') }, { path: other, kind: 'directory' })
  const cancellation = new AbortController()
  const cancelled = queue.run(cancellation.signal, async () => { seen.push('cancelled') }, { path: root, kind: 'directory' })
  const rejection = assert.rejects(cancelled, /cancelled/)
  cancellation.abort(); await rejection
  const last = queue.run(signal, async () => { seen.push('last') }, { path: path.join(root, 'a'), kind: 'file' })
  assert.deepEqual(seen, ['first', 'second', 'other'])
  release(); await Promise.all([first, last])
  assert.deepEqual(seen, ['first', 'second', 'other', 'last'])
})

test('explicitly shared files reject a second session stale write instead of overwriting the first', async t => {
  const f = fixture(t), filename = path.join(f.first, 'shared.txt')
  writeFileSync(filename, 'original')
  const permissions = { request: async () => {} } as unknown as PermissionService
  const commands = new CommandService(f.database, [], undefined, { deviceSettingsPath: path.join(f.directory, 'terminal.json') })
  const tools = (sessionId: string) => workspaceTools(f.workspace.forSession(sessionId), permissions, sessionId, randomUUID(), commands)
  const a = tools(f.a.id), b = tools(f.b.id), context = { callId: 'fixture', signal: new AbortController().signal }
  await a.find(tool => tool.name === 'read_file')!.execute({ path: 'shared.txt' }, context)
  await b.find(tool => tool.name === 'read_file')!.execute({ path: 'shared.txt' }, context)
  await a.find(tool => tool.name === 'write_file')!.execute({ path: 'shared.txt', content: 'A edited' }, context)
  await assert.rejects(b.find(tool => tool.name === 'write_file')!.execute({ path: 'shared.txt', content: 'B edited' }, context), /File changed since it was read/)
  assert.equal(readFileSync(filename, 'utf8'), 'A edited')
})
