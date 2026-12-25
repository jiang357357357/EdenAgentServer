import { randomBytes,randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { protect,verify } from '../external-devices/index.ts'
import { stamp } from '../external-service/index.ts'
import { botNumber,insert,type Bot } from './ownership.ts'
import { mapping } from './access.ts'

type Tx=<T>(fn:(db:DatabaseSync)=>T)=>T
const device=z.string().trim().min(1).max(128)
const credential=z.string().min(16).max(256)
const profile=z.object({nickname:z.string().max(100),avatar_url:z.string().max(500).nullable(),
  signature:z.string().max(4096),contacts:z.array(z.unknown()).max(50000),groups:z.array(z.unknown()).max(50000)}).partial()
export function sync(db:DatabaseSync,id:number,raw:unknown) {
  const v=profile.parse(raw)
  const fields={qq_nickname:v.nickname,avatar_url:v.avatar_url,signature:v.signature,
    qq_contacts:JSON.stringify(v.contacts),qq_groups:JSON.stringify(v.groups),last_seen:stamp(Date.now())}
  const pairs=Object.entries(fields).filter((item):item is [string,string|null]=>item[1]!==undefined)
  db.prepare('UPDATE qq_bot SET '+pairs.map(([k])=>k+'=?').join(',')+' WHERE id=?').run(...pairs.map(([,v])=>v),id)
}
function lookup(db:DatabaseSync,qq:string,device:string) {
  return db.prepare(`SELECT b.*,c.credential_hash FROM qq_bot b JOIN qq_bot_device_credential c ON c.bot_id=b.id
    WHERE b.bot_id=? AND c.device_id=? AND c.revoked_at IS NULL`).get(qq,device) as Bot|undefined
}
async function authenticate(tx:Tx,qq:string,id:string,password:string) {
  const record=tx(db=>lookup(db,qq,id))
  if (!record||!await verify(credential.parse(password),String(record.credential_hash))) throw Error('凭据无效')
  return (db:DatabaseSync)=>{
    const bot=lookup(db,qq,id)
    if (!bot||bot.credential_hash!==record.credential_hash||bot.owner_id!==record.owner_id) throw Error('凭据已撤销')
    db.prepare('UPDATE qq_bot_device_credential SET last_used_at=? WHERE bot_id=? AND device_id=?').run(stamp(Date.now()),bot.id,id)
    return bot
  }
}
function lease(db:DatabaseSync,token:string) {
  const row=db.prepare('SELECT owner_id FROM qq_bot_pairing_token WHERE token=? AND consumed_at IS NULL AND expires_at>?')
    .get(token,stamp(Date.now()))
  if (!row) throw Error('配对码已失效')
  return Number(row.owner_id)
}
function bind(db:DatabaseSync,qq:string,id:string,token:string,hash:string) {
  const owner=lease(db,token)
  const bot=db.prepare('SELECT * FROM qq_bot WHERE bot_id=?').get(qq) as Bot|undefined??insert(db,owner,qq)
  if (bot.owner_id!==owner) throw Error('机器人已绑定')
  const time=stamp(Date.now())
  db.prepare('UPDATE qq_bot_pairing_token SET consumed_at=?,bot_id=? WHERE token=?').run(time,bot.id,token)
  db.prepare(`INSERT INTO qq_bot_device_credential(bot_id,device_id,credential_hash,created_at,rotated_at,last_used_at)
    VALUES(?,?,?,?,?,?) ON CONFLICT(bot_id,device_id) DO UPDATE SET credential_hash=excluded.credential_hash,
    rotated_at=excluded.rotated_at,last_used_at=excluded.last_used_at,revoked_at=NULL`).run(bot.id,id,hash,time,time,time)
  return bot
}
export async function register(tx:Tx,raw:Record<string,unknown>,base:string,alive:()=>boolean) {
  const id=device.parse(raw.device_id??raw.deviceId),qq=botNumber.parse(raw.qq_number)
  const token=z.string().max(256).parse(raw.pairing_token??raw.pairingToken??'')
  if (token) tx(db=>lease(db,token))
  const fresh=token?randomBytes(48).toString('base64url'):undefined
  const hash=fresh?await protect(fresh):''
  const check=token?undefined:await authenticate(tx,qq,id,credential.parse(raw.device_credential??raw.deviceCredential))
  return tx(db=>{
    if (!alive()) throw Error('连接已关闭')
    const bot=check?check(db):bind(db,qq,id,token,hash)
    sync(db,bot.id,raw)
    return {id:bot.id,device:id,data:{bot_id:qq,bot_url:base.replace(/^http/,'ws')+'/ws/qq_devices/bot/'+qq+'/',
      ...mapping(db,bot.id),keywords:JSON.parse(String(bot.keywords)),device_credential:fresh}}
  })
}
export async function connect(tx:Tx,qq:string,id:string,password:string,alive:()=>boolean) {
  const check=await authenticate(tx,botNumber.parse(qq),device.parse(id),password)
  const channel=randomUUID()
  return tx(db=>{
    if (!alive()) throw Error('连接已关闭')
    const bot=check(db)
    db.prepare("UPDATE qq_bot SET active_ws_channel=?,status='online',last_seen=? WHERE id=?").run(channel,stamp(Date.now()),bot.id)
    const current=(db:DatabaseSync)=>{
      const row=lookup(db,qq,id)
      if (row?.active_ws_channel===channel&&row.credential_hash===bot.credential_hash&&row.owner_id===bot.owner_id) return row
    }
    return {id:bot.id,owner:bot.owner_id,device:id,channel,current,data:{bot_id:qq,status:'connected',command_protocol:1,
      connection_protocol:2,...mapping(db,bot.id),keywords:JSON.parse(String(bot.keywords))}}
  })
}
