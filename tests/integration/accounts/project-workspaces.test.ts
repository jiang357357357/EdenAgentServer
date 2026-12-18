import assert from 'node:assert/strict'
import { realpathSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { test } from 'node:test'
import type { SchemaRpcMethodMap } from '@eden/api'
import { workspaceRpc, workspaceResult, workspaceStartupFixture, type WorkspaceInfo } from './workspace-startup-fixture.ts'

type Project = SchemaRpcMethodMap['project.create']['result']
type Session = SchemaRpcMethodMap['session.create']['result']
type Move = SchemaRpcMethodMap['project.move_session']['result']

for (const origin of ['local', 'mon'] as const) {
  test(`${origin} projects persist shared session workspaces and preserve independent sessions`, async context => {
    const fixture = await workspaceStartupFixture(context, origin)
    const data = path.join(fixture.temporaryRoot, 'data')
    const folder = path.join(fixture.temporaryRoot, '项目目录')
    const file = 'project.txt'
    await mkdir(folder)
    await writeFile(path.join(folder, file), 'project workspace')
    await fixture.start(data)
    const token = origin === 'mon' ? 'account-a' : undefined
    const socket = await fixture.connect(token)

    const independent = await workspaceResult<Session>(socket, 'session.create', { title: '旧会话' })
    assert.ok((await workspaceRpc(socket, 'project.create', { name: '无效路径', path: path.join(folder, file) })).error)
    assert.deepEqual(await workspaceResult(socket, 'project.list'), [])
    const project = await workspaceResult<Project>(socket, 'project.create', { name: '项目示例', path: folder })
    assert.equal(project.path, realpathSync(folder))
    assert.deepEqual((await workspaceResult<Session[]>(socket, 'session.list')).map(session => session.id), [independent.id])

    const first = await workspaceResult<Session>(socket, 'session.create', { title: '', projectId: project.id })
    const second = await workspaceResult<Session>(socket, 'session.create', { title: '项目二', projectId: project.id })
    assert.equal(first.projectId, project.id)
    assert.equal(first.executionStatus, 'idle')
    assert.deepEqual((await workspaceResult<{ items: unknown[] }>(socket, 'message.list', { sessionId: first.id })).items, [])
    for (const session of [first, second]) {
      const workspace = await workspaceResult<WorkspaceInfo>(socket, 'workspace.info', { sessionId: session.id })
      assert.equal(workspace.path, project.path)
      assert.equal(workspace.status, 'ready')
      assert.equal((await workspaceResult<{ content: string }>(socket, 'workspace.read', { sessionId: session.id, path: file })).content, 'project workspace')
    }
    assert.equal((await workspaceResult<Session>(socket, 'session.read', { sessionId: independent.id })).projectId, undefined)
    assert.notEqual((await workspaceResult<WorkspaceInfo>(socket, 'workspace.info', { sessionId: independent.id })).path, project.path)
    assert.match((await workspaceRpc(socket, 'workspace.useDefault', { sessionId: first.id })).error?.message ?? '', /项目工作区/)
    assert.match((await workspaceRpc(socket, 'workspace.switch', { sessionId: first.id, path: fixture.temporaryRoot })).error?.message ?? '', /项目工作区/)

    if (origin === 'mon') {
      const other = await fixture.connect('account-b')
      assert.deepEqual(await workspaceResult(other, 'project.list'), [])
      assert.ok((await workspaceRpc(other, 'session.create', { title: '', projectId: project.id })).error)
      assert.deepEqual(await workspaceResult(other, 'session.list'), [], 'failed membership rolls back session creation')
      assert.ok((await workspaceRpc(other, 'workspace.info', { sessionId: first.id })).error)
    }

    await fixture.stop()
    await rename(folder, path.join(fixture.temporaryRoot, 'moved'))
    await fixture.start(data)
    const restarted = await fixture.connect(token)
    assert.deepEqual(await workspaceResult(restarted, 'project.list'), [project])
    const sessions = await workspaceResult<Session[]>(restarted, 'session.list')
    assert.deepEqual(sessions.filter(session => session.projectId === project.id).map(session => session.id).sort(), [first.id, second.id].sort())
    const missing = await workspaceResult<WorkspaceInfo>(restarted, 'workspace.info', { sessionId: first.id })
    assert.equal(missing.path, project.path)
    assert.equal(missing.status, 'missing')
    assert.ok((await workspaceRpc(restarted, 'workspace.read', { sessionId: first.id, path: file })).error)
  })

  test(`${origin} moves an existing chat between projects and restores its independent workspace`, async context => {
    const fixture = await workspaceStartupFixture(context, origin)
    const data = path.join(fixture.temporaryRoot, 'data')
    const original = path.join(fixture.temporaryRoot, '独立工作区')
    const a = path.join(fixture.temporaryRoot, '项目甲')
    const b = path.join(fixture.temporaryRoot, '项目乙')
    const filename = 'identity.txt'
    for (const directory of [original, a, b]) {
      await mkdir(directory)
      await writeFile(path.join(directory, filename), path.basename(directory))
    }
    await fixture.start(data)
    const token = origin === 'mon' ? 'account-a' : undefined
    const socket = await fixture.connect(token)
    const projectA = await workspaceResult<Project>(socket, 'project.create', { name: '甲', path: a })
    const projectB = await workspaceResult<Project>(socket, 'project.create', { name: '乙', path: b })
    const session = await workspaceResult<Session>(socket, 'session.create', { title: '保留标题' })
    const sessionId = session.id
    await workspaceResult(socket, 'workspace.switch', { sessionId, path: original })
    await workspaceResult(socket, 'session.set_pinned', { sessionId, pinned: true })
    const localPath = await workspaceResult<WorkspaceInfo>(socket, 'workspace.info', { sessionId })
    const read = () => workspaceResult<{ content: string }>(socket, 'workspace.read', { sessionId, path: filename })
    const move = (expectedProjectId: string | null, projectId: string | null) =>
      workspaceResult<Move>(socket, 'project.move_session', { sessionId, expectedProjectId, projectId })

    const moveA = await move(null, projectA.id)
    assert.equal(moveA.previousPath, localPath.path)
    assert.equal((await read()).content, '项目甲')
    assert.equal((await move(projectA.id, projectA.id)).changed, false)
    assert.match((await workspaceRpc(socket, 'project.move_session', {
      sessionId, expectedProjectId: null, projectId: projectB.id,
    })).error?.message ?? '', /归属已变更/)

    if (origin === 'mon') {
      const stranger = await fixture.connect('account-b')
      const foreign = await workspaceResult<Project>(stranger, 'project.create', { name: '另一个账号', path: b })
      const other = await workspaceResult<Session>(stranger, 'session.create', { title: '另一个账号会话' })
      assert.ok((await workspaceRpc(stranger, 'project.move_session', { sessionId, expectedProjectId: projectA.id, projectId: foreign.id })).error)
      assert.ok((await workspaceRpc(stranger, 'project.move_session', { sessionId: other.id, expectedProjectId: null, projectId: projectA.id })).error)
      assert.equal((await workspaceResult<Session>(stranger, 'session.read', { sessionId: other.id })).projectId, undefined)
    }

    const moveB = await move(projectA.id, projectB.id)
    assert.equal((await read()).content, '项目乙')
    assert.ok(BigInt(moveB.projectRevision) > BigInt(moveA.projectRevision))
    const detached = await move(projectB.id, null)
    assert.equal(detached.currentPath, localPath.path)
    assert.equal((await read()).content, '独立工作区')
    assert.ok(BigInt(detached.projectRevision) > BigInt(moveB.projectRevision))
    const saved = await workspaceResult<Session>(socket, 'session.read', { sessionId })
    assert.equal(saved.projectId, undefined)
    assert.equal(saved.projectRevision, detached.projectRevision)
    assert.equal(saved.title, '保留标题')
    assert.equal(saved.pinned, true)
    const history = await workspaceResult<{ items: { eventType: string; payload: { projectId?: string | null } }[] }>(socket, 'event.list', { sessionId })
    assert.deepEqual(history.items.filter(event => event.eventType === 'workspace.changed' && 'projectId' in event.payload)
      .map(event => event.payload.projectId), [projectA.id, projectB.id, null])

    await rename(b, path.join(fixture.temporaryRoot, '已移走'))
    assert.match((await workspaceRpc(socket, 'project.move_session', {
      sessionId, expectedProjectId: null, projectId: projectB.id,
    })).error?.message ?? '', /目标项目工作区不可用/)
    assert.equal((await workspaceResult<Session>(socket, 'session.read', { sessionId })).projectRevision, detached.projectRevision)
    await fixture.stop()
    await fixture.start(data)
    const restarted = await fixture.connect(token)
    assert.equal((await workspaceResult<Session>(restarted, 'session.read', { sessionId })).projectId, undefined)
    assert.equal((await workspaceResult<WorkspaceInfo>(restarted, 'workspace.info', { sessionId })).path, localPath.path)
  })
}
