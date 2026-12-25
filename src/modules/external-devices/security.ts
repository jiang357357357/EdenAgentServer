import { randomBytes, randomUUID, pbkdf2, timingSafeEqual, createHmac } from 'node:crypto'
import { promisify } from 'node:util'
import type { DatabaseSync } from 'node:sqlite'
import { stamp } from '../external-service/index.ts'

const derive=promisify(pbkdf2)
export const secret=()=>randomBytes(32).toString('base64url')
export const compact=()=>randomUUID().replaceAll('-','')
export const uuid=(id:string)=>id.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')
export const mac=(value:string)=>value.trim().toUpperCase().replaceAll(/[:-]/g,'').match(/.{2}/g)!.join(':')
export const validMac=/^(?:[\da-f]{12}|[\da-f]{2}(?::[\da-f]{2}){5}|[\da-f]{2}(?:-[\da-f]{2}){5})$/i
export async function protect(value:string) {
  const salt=randomBytes(18).toString('base64url')
  const hash=await derive(value,salt,1000000,32,'sha256')
  return ['pbkdf2_sha256','1000000',salt,hash.toString('base64')].join('$')
}
export async function verify(value:string,encoded:string) {
  const [algorithm,count,salt,hash]=encoded.split('$')
  const rounds=Number(count)
  if (algorithm!=='pbkdf2_sha256'||!salt||!hash||!Number.isInteger(rounds)||rounds<1||rounds>5000000) return false
  const found=await derive(value,salt,rounds,32,'sha256')
  const expected=Buffer.from(hash,'base64')
  return found.length===expected.length&&timingSafeEqual(found,expected)
}
export const digest=(key:string,value:string)=>createHmac('sha256',key).update(value).digest('hex')
const alphabet='23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
function codeFor(key:string,seed:string) {
  let n=Number.parseInt(digest(key,'esp32-claim-seed:'+seed).slice(0,10),16)
  let value=''
  for (let i=0;i<8;i++) {value+=alphabet[n%32];n=Math.floor(n/32)}
  return value
}
export function claimCode(db:DatabaseSync,key:string,id:number,now:number) {
  const seed=randomBytes(24).toString('hex'), claim=compact()
  const code=codeFor(key,seed)
  db.prepare('UPDATE esp32_device_claim SET consumed=1 WHERE device_id=? AND consumed=0').run(id)
  db.prepare(`INSERT INTO esp32_device_claim(id,device_id,code_seed,code_digest,expires_at,attempts,consumed,created_at)
    VALUES(?,?,?,?,?,0,0,?)`).run(claim,id,seed,digest(key,'esp32-claim-code:'+code),stamp(now+300000),stamp(now))
  return {claim_id:uuid(claim),display_code:code.slice(0,4)+'-'+code.slice(4),display_lines:[code.slice(0,4),code.slice(4)],
    expires_in:300,instruction:'在 Eden Web 的外接设备页面输入认领码'}
}
export function revoke(db:DatabaseSync,id:number,time:string) {
  db.prepare('UPDATE esp32_device_session SET connected=0,ended_at=? WHERE device_id=? AND ended_at IS NULL').run(time,id)
  db.prepare("UPDATE esp32_device SET esp_status='offline',updated_at=? WHERE id=?").run(time,id)
  db.prepare('UPDATE esp32_device_claim SET consumed=1 WHERE device_id=?').run(id)
}
export function detach(db:DatabaseSync,id:number,time:string) {
  db.prepare('UPDATE esp32_device_session SET ended_at=? WHERE device_id=? AND connected=0 AND ended_at IS NULL').run(time,id)
  db.prepare("UPDATE esp32_device_command SET status='failed',error_message='owner_changed',completed_at=? WHERE device_id=? AND status='accepted'").run(time,id)
  db.prepare("UPDATE esp32_call_invite SET status='ended',ended_at=?,ended_reason='owner_changed' WHERE device_id=? AND ended_at IS NULL").run(time,id)
  db.prepare('DELETE FROM esp32_call_lease WHERE device_id=?').run(id)
  db.prepare('UPDATE esp32_device SET owner_id=NULL,current_assistant_id=NULL,updated_at=? WHERE id=?').run(time,id)
}
