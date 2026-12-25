import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { accountKey, type Account } from './context.ts'

const day = 86_400_000
const stamp = (ms: number) => new Date(ms).toISOString().replace('T', ' ').replace('Z','000')
const denied = () => new Error('账号凭据无效或已过期')

/** Transitional writer for Django's UTC SQLite token tables. No schema creation or account DB attachment. */
export class IdentityStore {
  private readonly filename: string
  constructor(readonly source: string, filename: string, readonly mediaRoot?:string) {
    if (mediaRoot!==undefined && !path.isAbsolute(mediaRoot)) throw new Error('需要指定媒体目录绝对路径')
    const url = new URL(source)
    if (!['127.0.0.1','localhost','[::1]'].includes(url.hostname) || !['http:','https:'].includes(url.protocol)
        || url.username || url.password || url.search || url.hash || url.pathname !== '/')
      throw new Error('本机账号库只能用于本机 Core 来源')
    if (!path.isAbsolute(filename) || !lstatSync(filename).isFile()) throw new Error('需要指定已有的账号库绝对路径')
    this.filename = realpathSync(filename)
    this.transaction(db => {
      db.prepare('SELECT id FROM users_user LIMIT 0').all()
      db.prepare('SELECT key,user_id,created FROM authtoken_token LIMIT 0').all()
      db.prepare('SELECT key,user_id,created,last_used_at,expires_at,absolute_expires_at FROM users_auth_token LIMIT 0').all()
    })
  }

  async verify(source: string, token: string, signal: AbortSignal): Promise<Account> {
    if (new URL(this.source).href !== new URL(source).href || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(token)) throw denied()
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted()
      try {
        const userId = this.transaction(db => validate(db, token, Date.now()))
        if (!userId) throw denied()
        return { userId, coreBaseUrl: source, key: accountKey(source,userId) }
      } catch (error) {
        if (!busy(error) || attempt >= 6) throw denied()
        await delay(10 * (2 ** attempt), undefined, {signal})
      }
    }
  }

  authenticated<T>(token: string, action: (db: DatabaseSync, id: number, now: number) => T) {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(token)) return undefined
    return this.transaction(db => {
      const now = Date.now()
      const user = validate(db,token,now)
      return user ? action(db,Number(user),now) : undefined
    })
  }

  readOnly<T>(action:(db: DatabaseSync)=>T):T {
    const db = new DatabaseSync(this.filename,{readOnly:true})
    try {
      db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF')
      return action(db)
    } finally { db.close() }
  }

  transaction<T>(action: (db: DatabaseSync) => T): T {
    const db = new DatabaseSync(pathToFileURL(this.filename).href + '?mode=rw')
    try {
      db.exec('PRAGMA busy_timeout=0; PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE')
      const result = action(db)
      db.exec('COMMIT')
      return result
    } finally {
      // SQLite rolls back any pending transaction on close, including a failed commit.
      db.close()
    }
  }
}

function busy(error: unknown) {
  return error instanceof Error && 'errcode' in error && (error.errcode === 5 || error.errcode === 6)
}

function validate(db: DatabaseSync, token: string, now: number) {
  const row = db.prepare('SELECT t.user_id,t.created,t.expires_at,t.absolute_expires_at FROM users_auth_token t JOIN users_user u ON u.id=t.user_id WHERE t.key=?').get(token)
  if (!row) return legacy(db, token, now)
  const deadline = utc(row.absolute_expires_at)
  if (deadline <= now || utc(row.expires_at) <= now) {
    db.prepare('DELETE FROM users_auth_token WHERE key=?').run(token)
    return null
  }
  db.prepare('UPDATE users_auth_token SET last_used_at=?,expires_at=? WHERE key=?')
    .run(stamp(now), deadline <= now + day ? row.absolute_expires_at! : stamp(now + day), token)
  return id(row.user_id)
}

function legacy(db: DatabaseSync, token: string, now: number) {
  const row = db.prepare('SELECT t.user_id,t.created FROM authtoken_token t JOIN users_user u ON u.id=t.user_id WHERE t.key=?').get(token)
  if (!row) return null
  if (now - utc(row.created) > day) {
    db.prepare('DELETE FROM authtoken_token WHERE key=?').run(token)
    return null
  }
  return id(row.user_id)
}

function id(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) throw denied()
  return String(value)
}

function utc(value: unknown) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d{1,6})?$/.test(value)) throw denied()
  const ms = Date.parse(value.replace(' ', 'T') + 'Z')
  if (!Number.isFinite(ms)) throw denied()
  return ms
}
