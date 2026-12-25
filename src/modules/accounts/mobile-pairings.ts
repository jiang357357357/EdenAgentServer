import { randomUUID, createHash, randomBytes } from 'node:crypto'
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import { currentAccount, accountKey } from './context.ts'
import type { IdentityStore } from './identity-store.ts'

const stamp = (ms: number) => new Date(ms).toISOString().replace('T',' ').replace('Z','000')
const iso = (s: unknown) => String(s).replace(' ','T') + 'Z'
const uuid = (s: unknown) => String(s).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')

export class MobilePairings {
  static claim(store: IdentityStore, payload: unknown) {
    const input = z.object({code:z.string().regex(/^[A-Za-z0-9_-]{43}$/),device_name:z.unknown()}).safeParse(payload)
    if (!input.success) return {status:400,data:{error:'手机配对码格式无效'}}
    const {code,device_name:name} = input.data
    if (typeof name !== 'string' || !name.trim() || [...name].length > 80) return {status:400,data:{error:'设备名称无效'}}
    const credential = randomBytes(32).toString('base64url')
    return store.transaction(db => {
      const now = Date.now()
      const result = db.prepare('UPDATE Users_mobilepairing SET invite_digest=NULL,credential_digest=?,paired_at=?,expires_at=?,device_name=? ' +
        'WHERE invite_digest=? AND paired_at IS NULL AND expires_at>?')
        .run(createHash('sha256').update(credential).digest('hex'),stamp(now),stamp(now+90*86400000),name.trim(),
          createHash('sha256').update(code).digest('hex'),stamp(now))
      return result.changes === 1 ? {status:201,data:{credential}} : {status:410,data:{error:'配对码已失效，请在电脑上重新生成'}}
    })
  }

  static resolve(store: IdentityStore, header: string) {
    const credential = /^EdenMobile ([A-Za-z0-9_-]{43})$/.exec(header)?.[1]
    if (!credential) return
    const digest = createHash('sha256').update(credential).digest('hex')
    return store.transaction(db => {
      const row = db.prepare(`SELECT p.id,p.user_id,u.username,v.display_name
        FROM Users_mobilepairing p JOIN users_user u ON p.user_id=u.id
        LEFT JOIN user_preferences_userpreference v ON v.user_id=u.id
        WHERE p.credential_digest=? AND p.paired_at IS NOT NULL AND p.expires_at>?`)
        .get(digest,stamp(Date.now()))
      if (!row) return
      const userId = String(row.user_id)
      return {
        account: { userId, coreBaseUrl:store.source, key:accountKey(store.source,userId) },
        pairing_id: uuid(row.id),
        profile: { name:String(row.display_name ?? '').trim() || String(row.username) },
      }
    })
  }

  static disconnect(store: IdentityStore, header: string) {
    const credential = /^EdenMobile ([A-Za-z0-9_-]{43})$/.exec(header)?.[1]
    if (!credential) return false
    return store.transaction(db => db.prepare('DELETE FROM Users_mobilepairing WHERE credential_digest=? AND paired_at IS NOT NULL AND expires_at>?')
      .run(createHash('sha256').update(credential).digest('hex'),stamp(Date.now())).changes === 1)
  }

  constructor(private readonly store: IdentityStore, private readonly token: string) {}

  private owned<T>(action: (db: DatabaseSync, id: number, now: number) => T, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const account = currentAccount()
    const result = this.store.authenticated(this.token,(db,id,now) => {
      if (account?.key !== accountKey(this.store.source, String(id))) throw new Error('手机配对账号不匹配')
      return action(db,id,now)
    })
    if (result === undefined) throw new Error('手机配对需要有效登录')
    return result
  }

  list(signal?: AbortSignal) {
    return this.owned(listDevices,signal)
  }

  revoke(pair:string,signal?:AbortSignal) {
    return this.owned((db,id)=>revokeDevice(db,id,pair),signal)
  }

  invite(signal?:AbortSignal) {
    return this.owned(inviteDevice,signal)
  }
}

function listDevices(db:DatabaseSync,id:number,now:number) {
  return {
    devices: db.prepare('SELECT id,device_name,paired_at,expires_at FROM Users_mobilepairing WHERE user_id=? AND paired_at IS NOT NULL AND expires_at>? ORDER BY paired_at DESC')
      .all(id,stamp(now)).map(row => ({ id:uuid(row.id),device_name:String(row.device_name),
        paired_at:iso(row.paired_at),expires_at:iso(row.expires_at) })),
  }
}

function revokeDevice(db:DatabaseSync,id:number,pair:string) {
  db.prepare('DELETE FROM Users_mobilepairing WHERE user_id=? AND id=?').run(id,pair.replaceAll('-','').toLowerCase())
  return null
}

function inviteDevice(db:DatabaseSync,id:number,now:number) {
  const pair = randomUUID(), code = randomBytes(32).toString('base64url'), expires = stamp(now + 120_000)
  db.prepare('DELETE FROM Users_mobilepairing WHERE user_id=? AND (paired_at IS NULL OR expires_at<=?)').run(id,stamp(now))
  db.prepare("INSERT INTO Users_mobilepairing(id,user_id,invite_digest,expires_at,device_name) VALUES(?,?,?,?,'')")
    .run(pair.replaceAll('-',''),id,createHash('sha256').update(code).digest('hex'),expires)
  return {id:pair,code,expires_at:iso(expires)}
}

// HTTP has no session runtime. The verified token determines the owner in the same transaction as the operation.
export function pairingDirectory(store:IdentityStore,token:string,method:string,pair?:string) {
  return store.authenticated(token,(db,id,now)=>{
    if (pair && method==='DELETE') return {status:204,data:revokeDevice(db,id,pair)}
    if (!pair && method==='GET') return {status:200,data:listDevices(db,id,now)}
    if (!pair && method==='POST') return {status:201,data:inviteDevice(db,id,now)}
    return {status:405,data:{error:'请求方式无效'}}
  }) ?? {status:401,data:{error:'请先登录'}}
}
