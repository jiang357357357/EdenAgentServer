import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { workspaceAccountFile } from '../src/bootstrap/workspace-account.ts'

test('only standalone local workspaces discover an existing service database without Core', t => {
  const root = mkdtempSync(path.join(tmpdir(), 'eden-service-path-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const source = 'http://127.0.0.1:40011'
  const db = path.join(root, 'Data/Core/DB/SQLite/db.sqlite3')
  assert.equal(workspaceAccountFile(root, source, true), undefined)
  mkdirSync(path.dirname(db), { recursive: true })
  writeFileSync(db, '')
  assert.equal(workspaceAccountFile(root, source), undefined)
  assert.equal(workspaceAccountFile(root, 'https://example.org', true), undefined)
  assert.deepEqual(workspaceAccountFile(root, source, true), {
    db, mediaRoot: path.join(root, 'Data/Core/File'),
  })
  mkdirSync(path.join(root, 'Core'))
  writeFileSync(path.join(root, 'Core/.monconfig'),
    '[server]\nPORT=40011\n[django]\nDB_ENGINE=django.db.backends.sqlite3\nDB_NAME=legacy.sqlite3\n')
  assert.equal(workspaceAccountFile(root, source, true)?.db, db)
  const legacy = path.join(root, 'Core/legacy.sqlite3')
  writeFileSync(legacy, '')
  assert.equal(workspaceAccountFile(root, source, true)?.db, db)
  assert.equal(workspaceAccountFile(root, source, false)?.db, legacy)
  rmSync(db)
  assert.equal(workspaceAccountFile(root, source, true)?.db, legacy)
  assert.equal(workspaceAccountFile(root, 'http://127.0.0.1:40012', true), undefined)
})
