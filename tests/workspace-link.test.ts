import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { WorkspaceService, resolveWorkspaceLink } from '../src/modules/workspace/index.ts'
import { SessionRepository, SessionService } from '../src/modules/sessions/index.ts'
import { PermissionService } from '../src/modules/permissions/index.ts'
import { accountKey, withAccount } from '../src/modules/accounts/index.ts'
import { workspaceRoutes } from '../src/transport/rpc/workspace.routes.ts'

test('chat links resolve per session and classify targets without returning file content', async t => {
  const directory = realpathSync(mkdtempSync(path.join(tmpdir(), 'eden-link-')))
  const root = path.join(directory, '工作区'), build = path.join(root, 'build'), sibling = path.join(directory, 'other')
  mkdirSync(build, { recursive: true }); mkdirSync(sibling)
  const database = new EdenDatabase(':memory:', 'mon')
  const repository = new SessionRepository(database, 'mon')
  const sessions = new SessionService(repository, undefined)
  const workspace = new WorkspaceService(database, [])
  const routes = workspaceRoutes(workspace, sessions, new PermissionService(database, repository.events))
  t.after(async () => { await sessions.close(); database.close(); rmSync(directory, { recursive: true, force: true }) })
  const model = (id: string) => ({ coreBaseUrl: 'http://fixture.local', userId: id, key: accountKey('http://fixture.local', id) })
  await withAccount(model('test'), async () => {
    const id = repository.create('链接').id
    const second = repository.create('其他工作区').id
    const scoped = workspace.forSession(id)
    const locate = (input: string, sessionId = id) => Promise.resolve(routes['workspace.resolveLink']!({ sessionId, path: input }))
    await assert.rejects(locate('README.md'), /选择工作区/)
    scoped.switch(root)
    workspace.forSession(second).switch(sibling)
    const log = path.join(build, '日志 文件.md')
    writeFileSync(log, 'test')
    writeFileSync(path.join(build, '固件.zip'), '')
    writeFileSync(path.join(build, 'custom'), Buffer.from([3, 0, 9]))
    writeFileSync(path.join(build, 'utf8'), 'a'.repeat(8191) + '中文')
    writeFileSync(path.join(sibling, 'other.txt'), 'test')
    const metadata = { root, path: log, name: '日志 文件.md', size: 4, binary: false, type: 'file' }
    assert.deepEqual(await locate('./build/日志 文件.md'), metadata)
    assert.deepEqual(await locate(log), metadata)
    assert.deepEqual(await locate('build/'), { root, path: build, name: 'build', size: null, binary: false, type: 'directory' })
    assert.equal((await resolveWorkspaceLink(scoped, 'build\\固件.zip')).binary, true)
    assert.equal((await resolveWorkspaceLink(scoped, 'build/custom')).binary, true)
    assert.equal((await resolveWorkspaceLink(scoped, 'build/utf8')).binary, false)
    await assert.rejects(locate('missing.md'), /找不到/)
    await assert.rejects(locate(log, second), /超出/)
    await assert.rejects(locate('../other/other.txt'), /超出/)
    await assert.rejects(async () => withAccount(model('foreign'), () => locate(log)), /不属于当前账号/)
    for (const invalid of ['https://example.invalid/a.txt', '//server/file', '\\\\host\\share', 'bad\0path', 'file.txt:hidden']) {
      await assert.rejects(locate(invalid), /路径/)
    }
    mkdirSync(path.join(root, '.eden-shared-backups'))
    await assert.rejects(locate('.eden-shared-backups'), /恢复目录/)
    symlinkSync(sibling, path.join(root, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(locate('escape/other.txt'), /超出/)
    const inFlight = resolveWorkspaceLink(scoped, log)
    scoped.switch(sibling)
    await assert.rejects(inFlight, /工作区已变更/)
  })
})
