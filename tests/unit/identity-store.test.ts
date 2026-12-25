import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { AccountAuthentication, IdentityStore, accountKey } from '../../src/modules/accounts/index.ts'

const source = 'http://127.0.0.1:40011'
const stamp = (ms: number) => new Date(ms).toISOString().replace('T',' ').replace('Z','000')
const day = 86400000

test('local identity uses the existing source, sliding and hard deadlines, and individual revocations', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'eden-mon-id-'))
  const filename = path.join(root, '测试 identity.sqlite3')
  const db = new DatabaseSync(filename)
  t.after(() => { db.close(); rmSync(root, {recursive: true, force: true}) })
  db.exec('CREATE TABLE users_user (id INTEGER PRIMARY KEY); INSERT INTO users_user VALUES (1),(2);' +
    'CREATE TABLE users_auth_token (key TEXT PRIMARY KEY,user_id INTEGER,created TEXT,last_used_at TEXT,expires_at TEXT,absolute_expires_at TEXT);' +
    'CREATE TABLE authtoken_token (key TEXT PRIMARY KEY,user_id INTEGER,created TEXT)')
  const now = Date.now()
  const insert = (key: string, user: number, expires: number, hard: number) =>
    db.prepare('INSERT INTO users_auth_token VALUES(?,?,?,NULL,?,?)').run(key,user,stamp(now-1000),stamp(now+expires),stamp(now+hard))
  const first = 'a'.repeat(64), second = 'b'.repeat(64), third = 'c'.repeat(64)
  insert(first,1,10000,day*2)
  insert(second,2,10000,60000)
  insert(third,1,10000,day*3)
  const store = new IdentityStore(source,filename)
  const auth = new AccountAuthentication(source,store)
  assert.equal((await auth.verify(first)).key,accountKey(source,'1'))
  assert.equal((await auth.verify(second)).key,accountKey(source,'2'))
  const expiry = (key: string) => db.prepare('SELECT expires_at FROM users_auth_token WHERE key=?').get(key)?.expires_at
  assert.ok(String(expiry(first)) >= stamp(now+day))
  assert.equal(expiry(second),stamp(now+60000))
  db.prepare('DELETE FROM users_auth_token WHERE key=?').run(first)
  await assert.rejects(auth.verify(first))
  assert.equal((await auth.verify(third)).userId,'1')
  await assert.rejects(new AccountAuthentication('http://localhost:50000',store).verify(second))
  assert.throws(() => new IdentityStore('https://example.org',filename))
  assert.throws(() => new IdentityStore(source, path.join(root,'missing')))
  assert.equal(existsSync(path.join(root,'missing')),false)
  for (const [token, idle, hard] of [['d',-1000,day],['e',day,-1000]] as const) {
    const key = token.repeat(64)
    insert(key,1,idle,hard)
    await assert.rejects(auth.verify(key))
    assert.equal(expiry(key),undefined)
  }
  for (const [token, age] of [['1',day+5000],['2',1000]] as const) {
    const key = token.repeat(40)
    db.prepare('INSERT INTO authtoken_token VALUES(?,?,?)').run(key,2,stamp(now-age))
    if (age > day) await assert.rejects(auth.verify(key))
    else assert.equal((await auth.verify(key)).userId,'2')
  }
  await assert.rejects(auth.verify('invalid'))
  await assert.rejects(auth.verify(second,AbortSignal.abort()))
  db.exec('BEGIN IMMEDIATE')
  const verify = auth.verify(second)
  setTimeout(() => db.exec('COMMIT'),20)
  assert.equal((await verify).userId,'2')
})
