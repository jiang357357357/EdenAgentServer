import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { linkSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import test, { type TestContext } from 'node:test'
import { sharedWorkspaceRoutes } from '../../../src/transport/rpc/shared-workspace.routes.ts'
import { sharedFile, sharedModelFixture } from './model-tools-fixture.ts'

function fixture(t: TestContext) {
  const f = sharedModelFixture(t)
  const view = sharedWorkspaceRoutes(f.service)['sharedWorkspace.fileView']
  const index = (relativePath: string) => {
    const file = sharedFile(relativePath)
    f.index.get(f.first)!.push(file)
    return { sessionId: f.a.id, expectedWorkspacePath: f.first, directoryRevision: f.service.directory(f.a.id).revision,
      spaceId: f.spaces[0]!.id, fileId: file.fileId, relativePath, preview: true }
  }
  return { ...f, view, indexFile: index }
}

test('offline shared previews and reveal use the bound library, never the same-named project file', async t => {
  const f = fixture(t)
  f.states.set(f.first, { state: 'offline' })
  const input = f.indexFile('说明/README.md')
  for (const root of [f.first, f.project]) {
    mkdirSync(path.join(root, '说明'))
    writeFileSync(path.join(root, input.relativePath), root === f.first ? '资料库' : '当前项目')
  }
  const location = { root: f.first, path: path.join(f.first, input.relativePath), size: 9, truncated: false }
  assert.deepEqual(await f.view(input), { ...location, kind: 'text', content: '资料库' })
  const { sessionId, ...workerInput } = input
  assert.deepEqual(await f.view({ ...workerInput, preview: false }), { ...location, kind: 'location', content: '' })
  assert.equal(f.workspace.forSession(sessionId).root(), f.project)
  assert.equal(readFileSync(path.join(f.project, input.relativePath), 'utf8'), '当前项目')
  assert.deepEqual(f.mutations, [])
})

test('shared previews reject stale selection, rebinding, renamed or removed entries and unindexed paths', async t => {
  const f = fixture(t), input = f.indexFile('readme.txt')
  writeFileSync(path.join(f.first, input.relativePath), 'ok')
  await assert.rejects(f.view({ ...input, fileId: randomUUID() }), /移除或改名/)
  await assert.rejects(f.view({ ...input, relativePath: 'other.txt', preview: false }), /移除或改名/)
  await assert.rejects(f.view({ ...input, spaceId: randomUUID() }), /已切换/)
  await assert.rejects(f.view({ ...input, expectedWorkspacePath: f.project }), /已变更/)
  const file = f.index.get(f.first)![0]!
  file.deleted = true
  await assert.rejects(f.view(input), /移除或改名/)
  file.deleted = false
  f.service.selectDirectory(f.a.id, f.second, input.directoryRevision)
  f.service.selectDirectory(f.a.id, f.first, f.service.directory(f.a.id).revision)
  await assert.rejects(f.view(input), /已变更/)
})

test('an indexed name cannot expose credentials, traversal, junctions, hardlinks or missing files', async t => {
  const f = fixture(t)
  writeFileSync(path.join(f.project, 'note.txt'), 'private')
  writeFileSync(path.join(f.first, '.env'), 'private')
  symlinkSync(f.project, path.join(f.first, 'link'), 'junction')
  linkSync(path.join(f.project, 'note.txt'), path.join(f.first, 'note.txt'))
  for (const relative of ['.env', '../当前项目/note.txt', 'link/note.txt', 'note.txt']) {
    const input = f.indexFile(relative)
    await assert.rejects(f.view(input))
    await assert.rejects(f.view({ ...input, preview: false }))
  }
  await assert.rejects(f.view(f.indexFile('missing.txt')), /本机没有此文件/)
})

test('previews bound image size and text bytes without splitting UTF-8 or returning binary content', async t => {
  const f = fixture(t)
  async function preview(name: string, bytes: string | Buffer) {
    writeFileSync(path.join(f.first, name), bytes)
    const value = await f.view(f.indexFile(name)) as Record<string, unknown>
    return [value.kind, value.content, value.truncated]
  }
  const prefix = 'a'.repeat(1024 * 1024 - 1)
  assert.deepEqual(await preview('large.txt', prefix + '中'), ['text', prefix, true])
  assert.deepEqual(await preview('raw.bin', Buffer.from([1, 0, 2])), ['binary', '', false])
  assert.deepEqual(await preview('photo.jpg', Buffer.from([255, 216, 255])), ['image', 'data:image/jpeg;base64,/9j/', false])
  assert.deepEqual(await preview('large.png', Buffer.alloc(4 * 1024 * 1024 + 1)), ['binary', '', true])
})
