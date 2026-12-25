import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import type { IdentityStore } from './identity-store.ts'
import { shanghaiTime } from './timestamps.ts'

const path = '/api/users/me/activity-presence/'
export const activityPath = (url:string)=>url===path || url===path+'?fresh=1' || url===path+'?refresh-request=1'
const facts = z.record(z.string(),z.unknown())
const schema = z.object({captured_at:z.string().datetime({offset:true}),system_input:facts.optional(),
  session:facts.optional(),foreground_window:facts.optional(),media:facts.optional(),monagent:facts.optional(),
  sources:facts.optional(),recent_events:z.array(facts).max(20).optional(),
  collection_errors:z.array(z.string().trim().min(1).max(500)).max(20).optional()}).strict()
const denied = {status:401,data:{detail:'请先登录'}}
const stamp = (ms:number)=>new Date(ms).toISOString().replace('T',' ').replace('Z','000')
const empty = {available:false,payload:null,captured_at:null,received_at:null}

function read(db:DatabaseSync,owner:number) {
  return db.prepare('SELECT * FROM users_activity_presence WHERE user_id=?').get(owner)
}
function snapshot(row:Record<string,SQLOutputValue>|undefined) {
  if (!row) return empty
  return {available:true,payload:JSON.parse(String(row.payload)),captured_at:row.captured_at?shanghaiTime(row.captured_at):null,
    received_at:shanghaiTime(row.received_at),source_client_id:row.source_client_id}
}

function update(db:DatabaseSync,owner:number,now:number,body:unknown,client:string) {
  const result = schema.safeParse(body)
  if (!result.success) return {status:400,data:{detail:'活动事实快照格式无效'}}
  const captured = stamp(Date.parse(result.data.captured_at))
  const payload = JSON.stringify({...result.data,captured_at:shanghaiTime(captured)})
  if (Buffer.byteLength(payload)>16384) return {status:400,data:{detail:'活动事实快照不能超过 16 KiB'}}
  db.prepare('INSERT INTO users_activity_presence(user_id,payload,captured_at,received_at,source_client_id) VALUES(?,?,?,?,?) '+
    'ON CONFLICT(user_id) DO UPDATE SET payload=excluded.payload,captured_at=excluded.captured_at,'+
    'received_at=excluded.received_at,source_client_id=excluded.source_client_id,'+
    'refresh_requested_at=CASE WHEN refresh_requested_at<=excluded.captured_at THEN NULL ELSE refresh_requested_at END')
    .run(owner,payload,captured,stamp(now),client.slice(0,128))
  return {status:200,data:snapshot(read(db,owner))}
}

export async function freshActivity(store:IdentityStore,token:string,signal:AbortSignal) {
  signal.throwIfAborted()
  const request = store.authenticated(token,(db,owner,now)=>{
    const time = stamp(now)
    db.prepare("INSERT INTO users_activity_presence(user_id,payload,source_client_id,received_at,refresh_requested_at) VALUES(?,'{}','',?,?) "+
      'ON CONFLICT(user_id) DO UPDATE SET refresh_requested_at=excluded.refresh_requested_at').run(owner,time,time)
    return {owner,time}
  })
  if (!request) return denied
  const requested_at = shanghaiTime(request.time)
  const deadline = performance.now()+6000
  while (performance.now()<deadline) {
    await wait(100,undefined,{signal})
    const ready = store.readOnly(db=>db.prepare('SELECT 1 FROM users_activity_presence WHERE user_id=? '+
      'AND captured_at BETWEEN ? AND ? AND received_at>=?').get(request.owner,request.time,stamp(Date.now()+5000),request.time))
    if (!ready) continue
    const data = store.authenticated(token,(db,owner,now)=>{
      if (owner!==request.owner) return undefined
      const row = read(db,owner)
      if (!row || String(row.captured_at)<request.time || String(row.captured_at)>stamp(now+5000) ||
          String(row.received_at)<request.time) return null
      return {...snapshot(row),fresh:true,requested_at}
    })
    if (data===undefined) return denied
    if (data) return {status:200,data}
  }
  return {status:200,data:{...empty,fresh:false,requested_at,error:'桌面采集端未在本次请求期限内返回当前状态'}}
}

export function activityRequest(store:IdentityStore,token:string,method:string,url:string,body:unknown,client:string,signal:AbortSignal) {
  if (method==='GET' && url===path+'?fresh=1') return freshActivity(store,token,signal)
  return store.authenticated(token,(db,owner,now)=>{
    if (method==='PUT' && url===path) return update(db,owner,now,body,client)
    if (method!=='GET') return {status:405,data:{detail:'请求方式无效'}}
    const row = read(db,owner)
    if (url===path+'?refresh-request=1') return {status:200,data:{refresh_requested:String(row?.refresh_requested_at ?? '')>=stamp(now-20000)}}
    return {status:200,data:snapshot(row)}
  }) ?? denied
}
