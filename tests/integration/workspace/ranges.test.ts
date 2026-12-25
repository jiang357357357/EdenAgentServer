import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { WorkspaceService } from '../../../src/modules/workspace/workspace-service.ts'
import { workspaceReadTools } from '../../../src/modules/workspace/workspace-read-tools.ts'

test('workspace range reads reuse snapshots and preserve order, limits, errors and cancellation', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'eden-ranges-'))
  const db = new EdenDatabase(':memory:', 'local')
  t.after(() => { db.close(); rmSync(root, { recursive: true }) })
  const workspace = new WorkspaceService(db, [])
  workspace.switch(root)
  const reads = t.mock.method(workspace, 'readForModel')
  const tools = workspaceReadTools(workspace, 'test')
  const controller = new AbortController()
  const run = async (name: string, input: Record<string, unknown>) =>
    tools.find(tool => tool.name === name)!.execute(input, { callId: name, signal: controller.signal })
  const file = { path: 'a.ts' }
  writeFileSync(path.join(root, file.path), '甲\r\nBeta12\r\nbeta34\n')
  writeFileSync(path.join(root, 'b.txt'), 'Beta56')
  const result = await run('read_files', { files: [{ ...file, endLine: 1 }, { path: 'missing' }, { path: './a.ts', startLine: 2 }] })
  assert.equal(reads.mock.callCount(), 1)
  assert.deepEqual(result, { files: [
    { path: 'a.ts', content: '甲', startLine: 1, endLine: 1, totalLines: 3, nextLine: 2, truncated: false },
    { path: 'missing', error: 'ENOENT' },
    { path: './a.ts', content: 'Beta12\nbeta34', startLine: 2, endLine: 3, totalLines: 3, nextLine: null, truncated: false },
  ] })
  await assert.rejects(run('read_file', { ...file, startLine: 1, offset: 0 }), /combine/)
  assert.match(JSON.stringify(await run('read_file', { ...file, offset: 0, limit: 4 })), /nextOffset/)
  const matches = async (name: string, input: Record<string, unknown>) =>
    (await run(name, input) as { matches: unknown[] }).matches
  assert.deepEqual(await matches('glob_files', { pattern: '**/*.ts' }), [{ path: 'a.ts', preview: 'a.ts', line: null }])
  assert.deepEqual(await matches('search_files', { query: '^Beta[0-9]+$', regex: true, caseSensitive: true, include: '**/*.ts' }),
    [{ path: 'a.ts', preview: 'Beta12', line: 2 }])
  assert.equal((await matches('search_files', { query: 'beta' })).length, 3)
  await assert.rejects(run('search_files', { query: '[', regex: true }), /regular expression/i)
  const original = await workspace.writeSnapshot('test', file.path)
  writeFileSync(path.join(root, file.path), 'x'.repeat(140000))
  assert.equal(await workspace.writeSnapshot('test', file.path), original)
  assert.notEqual(await workspace.writeSnapshot('fresh', file.path), original)
  await assert.rejects(run('read_file', { ...file, startLine: 1 }), /line_exceeds_budget/)
  assert.equal(await workspace.writeSnapshot('test', file.path), original)
  writeFileSync(path.join(root, file.path), 'x\n'.repeat(100000))
  const large = await run('read_file', { ...file, endLine: 100000 }) as { truncated: boolean }
  assert.ok(large.truncated)
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 131072)
  controller.abort()
  await assert.rejects(run('read_files', { files: [file] }), /abort/i)
})
