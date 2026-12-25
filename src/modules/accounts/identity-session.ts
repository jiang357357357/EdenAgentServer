import { randomBytes, pbkdf2, timingSafeEqual } from 'node:crypto'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { promisify } from 'node:util'
import { z } from 'zod'
import type { IdentityStore } from './identity-store.ts'
import { accountProfile, userDetails } from './identity-profile.ts'

const derive = promisify(pbkdf2)
const iterations = 1_200_000
const day = 86_400_000
const stamp = (ms: number) => new Date(ms).toISOString().replace('T',' ').replace('Z','000')
const iso = (s: SQLOutputValue | undefined) => String(s).replace(' ','T') + 'Z'
const login = z.object({ username: z.string().min(1).max(150), password: z.string().min(1).max(4096),
  client_id: z.string().max(128).default(''), client_type: z.string().max(32).default('') })
const registration = z.object({ username: z.string().trim().min(1).max(150), password: z.string().trim().min(8).max(4096) })
const rejected = { status: 401, data: { error: '用户名或密码错误' } }
const invalid = { status: 401, data: { valid: false, code: 'TOKEN_EXPIRED', error: 'Token已过期或无效' } }

async function encode(password: string, salt: string, rounds: number) {
  const hash = await derive(password, salt, rounds, 32, 'sha256')
  return ['pbkdf2_sha256', rounds, salt, hash.toString('base64')].join('$')
}

export function hashAccountPassword(password: string) {
  return encode(password, randomBytes(18).toString('hex'), iterations)
}

async function matches(password: string, encoded: unknown) {
  const parts = typeof encoded === 'string' && /^pbkdf2_sha256\$\d{1,8}\$[^$]{1,128}\$[A-Za-z0-9+/]{43}=$/.test(encoded)
    ? encoded.split('$') : []
  const rounds = Number(parts[1])
  const valid = rounds > 0 && rounds <= 5_000_000
  const result = await encode(password, parts[2] ?? randomBytes(18).toString('hex'), valid ? rounds : iterations)
  const actual = Buffer.from(result), expected = Buffer.from(String(encoded))
  return valid && actual.length === expected.length && timingSafeEqual(actual, expected)
}

type Metadata = {client_type: string; client_id: string; user_agent: string; ip_address: string | null}

function issue(db: DatabaseSync, id: number, meta: Metadata, now: number, deadline?: string) {
  const hard = deadline ?? stamp(now + 7*day)
  const expires = hard < stamp(now + day) ? hard : stamp(now + day)
  const existing = meta.client_id && !deadline ? db.prepare(
    'SELECT key,expires_at,absolute_expires_at FROM users_auth_token WHERE user_id=? AND client_id=? ORDER BY created DESC LIMIT 1'
  ).get(id,meta.client_id) : undefined
  const live = existing && String(existing.expires_at) > stamp(now) && String(existing.absolute_expires_at) > stamp(now)
  const token = live ? String(existing.key) : randomBytes(32).toString('hex')
  if (live) {
    db.prepare('UPDATE users_auth_token SET last_used_at=?,expires_at=?,client_type=?,user_agent=?,ip_address=? WHERE key=?')
      .run(stamp(now), String(existing.absolute_expires_at) < expires ? existing.absolute_expires_at! : expires,
        meta.client_type, meta.user_agent, meta.ip_address, token)
  } else {
    if (existing) db.prepare('DELETE FROM users_auth_token WHERE key=?').run(existing.key!)
    db.prepare('INSERT INTO users_auth_token(key,user_id,client_id,client_type,user_agent,ip_address,created,expires_at,absolute_expires_at) VALUES(?,?,?,?,?,?,?,?,?)')
      .run(token,id,meta.client_id,meta.client_type,meta.user_agent,meta.ip_address,stamp(now),expires,hard)
  }
  return token
}

function info(db: DatabaseSync, key: string, username: string, now: number) {
  const row = db.prepare('SELECT created,expires_at,absolute_expires_at,client_id,client_type FROM users_auth_token WHERE key=?').get(key)
  const old = !row ? db.prepare('SELECT created FROM authtoken_token WHERE key=?').get(key) : undefined
  if (!row && !old) throw new Error('Token unavailable')
  const created = iso((row || old)!.created)
  const expires = row ? iso(row.expires_at) : new Date(Date.parse(created)+day).toISOString()
  const hard = row ? iso(row.absolute_expires_at) : expires
  const remaining = Math.max(0, Date.parse(expires)-now)
  return { valid: true, user: username, created_at: created, expires_at: expires, absolute_expires_at: hard,
    remaining_seconds: Math.floor(remaining/1000), remaining_hours: remaining/3600000,
    absolute_remaining_seconds: Math.max(0,Math.floor((Date.parse(hard)-now)/1000)),
    client_id: row?.client_id ?? '', client_type: row?.client_type ?? 'legacy' }
}

function revoke(db: DatabaseSync, token: string) {
  db.prepare('DELETE FROM users_auth_token WHERE key=?').run(token)
  db.prepare('DELETE FROM authtoken_token WHERE key=?').run(token)
}

export class IdentitySession {
  constructor(private readonly store: IdentityStore) {}

  async register(input: unknown) {
    const parsed = registration.safeParse(input)
    if (!parsed.success) return {status:400,data:{error:'用户名或密码格式无效'}}
    const {username,password} = parsed.data
    const hash = await hashAccountPassword(password)
    return this.store.transaction(db => {
      if (db.prepare('SELECT id FROM users_user WHERE username=?').get(username))
        return {status:400,data:{error:'用户名已存在'}}
      const {lastInsertRowid} = db.prepare("INSERT INTO users_user(username,password,role,is_staff,is_superuser,date_joined) VALUES(?,?,'user',0,0,?)")
        .run(username,hash,stamp(Date.now()))
      return {status:201,data:userDetails(db, Number(lastInsertRowid),true)}
    })
  }

  async login(input: unknown, agent: string) {
    const parsed = login.safeParse(input)
    if (!parsed.success) return {status:400,data:{error:'用户名或密码格式无效'}}
    const {username,password,client_id,client_type} = parsed.data
    const row = this.store.transaction(db => db.prepare('SELECT id,password FROM users_user WHERE username=?').get(username))
    if (!await matches(password,row?.password) || !row) return rejected
    return this.store.transaction(db => {
      const now = Date.now(), id = Number(row.id)
      const updated = db.prepare('UPDATE users_user SET last_login=? WHERE id=? AND username=? AND password=?')
        .run(stamp(now),id,username,row.password!)
      if (updated.changes !== 1) return rejected
      const user = userDetails(db,id,true)
      const token = issue(db,id,{client_id,client_type,user_agent:agent.slice(0,512),ip_address:'127.0.0.1'},now)
      const tokenInfo = info(db,token,username,now)
      return {status:200,data:{message:'登录成功',user,token,agent_settings:user.agent_settings,expires_in:86400,
        expires_at:tokenInfo.expires_at,absolute_expires_at:tokenInfo.absolute_expires_at,absolute_expires_in:604800}}
    })
  }

  serviceLease(user:string, client_id:string, client_type:string) {
    if (!/^[1-9]\d*$/.test(user) || !Number.isSafeInteger(Number(user))) return undefined
    return this.store.transaction(db => {
      if (!db.prepare('SELECT id FROM users_user WHERE id=?').get(user)) return undefined
      const now = Date.now(), hard = stamp(now + 1200000)
      const current = db.prepare('SELECT key FROM users_auth_token WHERE user_id=? AND client_id=? AND client_type=? ' +
        'AND expires_at>? AND absolute_expires_at>? ORDER BY created DESC LIMIT 1').get(user,client_id,client_type,stamp(now),stamp(now))
      const token = current ? String(current.key) : issue(db,Number(user),
        {client_id,client_type,user_agent:'',ip_address:'127.0.0.1'},now,hard)
      if (current) db.prepare('UPDATE users_auth_token SET last_used_at=?,expires_at=?,absolute_expires_at=? WHERE key=?')
        .run(stamp(now),hard,hard,token)
      return {token,user_id:Number(user),expires_at:iso(hard),expires_in:1200}
    })
  }

  session(action: string, token: string) {
    if (action === 'logout') {
      this.store.transaction(db => revoke(db,token))
      return {status:200,data:{message:'登出成功'}}
    }
    return this.store.authenticated(token, (db,id,now) => {
      if (action === 'me/profile') return {status:200,data:accountProfile(db,id)}
      const user = userDetails(db,id,action === 'me')
      if (action === 'me') return {status:200,data:user}
      if (action === 'refresh-token') {
        const prev = db.prepare('SELECT client_id,client_type,user_agent,ip_address,absolute_expires_at FROM users_auth_token WHERE key=?').get(token)
        revoke(db,token)
        const next = issue(db,id,{client_id:String(prev?.client_id ?? ''),client_type:String(prev?.client_type ?? ''),
          user_agent:String(prev?.user_agent ?? ''),ip_address:prev?.ip_address ? String(prev.ip_address) : null},
          now,prev ? String(prev.absolute_expires_at) : undefined)
        const details = info(db,next,user.username,now)
        return {status:200,data:{message:'Token刷新成功',token:next,user,expires_in:86400,
          absolute_expires_at:details.absolute_expires_at,absolute_remaining_seconds:details.absolute_remaining_seconds}}
      }
      return {status:200,data:{valid:true,user,token_info:info(db,token,user.username,now)}}
    }) ?? invalid
  }
}
