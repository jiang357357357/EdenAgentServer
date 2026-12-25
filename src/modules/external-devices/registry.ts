import { z } from 'zod'
import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import { failure,page,positive,present,reply,stamp,type RequestContext } from '../external-service/index.ts'
import { claimCode,detach,digest,mac,protect,revoke,secret,validMac } from './security.ts'
import { commands } from './commands.ts'

export const hardware=/^\/api\/devices\/esp32\/devices\/(?:(claim|my_devices|online_devices)\/|(\d+)\/(?:(rotate_secret|unclaim)\/)?)?$/
export const agentDevices=/^\/api\/agent\/devices\/esp32\/(?:(\d+)\/|commands\/(?:([a-f0-9-]+)\/)?)?$/
import type { DeviceBus } from './types.ts'
export type { DeviceBus } from './types.ts'
type DeviceContext=RequestContext & {bus:DeviceBus;after:(operation:()=>void)=>void;staff:boolean}
type Row=Record<string,SQLOutputValue>
const types={audio_device:'音频设备',smart_speaker:'智能音箱',voice_assistant:'语音助手',iot_device:'物联网设备'}
const config=z.object({
  esp_device_name:z.string().trim().min(1).max(100),esp_device_type:z.enum(['audio_device','smart_speaker','voice_assistant','iot_device']).optional(),
  esp_model:z.enum(['s3','p4']).optional(),esp_startup_video_url:z.string().url().max(500).nullish(),
  current_assistant:positive.nullish()
})
const create=config.extend({esp_device_id:z.string().trim().regex(validMac).transform(mac),owner:positive.nullish(),
  provisioning_secret:z.string().min(16).max(256).optional()})
const select=`SELECT d.id,d.esp_device_id,d.esp_device_name,d.esp_device_type,d.esp_model,d.esp_status,d.esp_firmware_version,
  d.esp_protocol_version,d.esp_capabilities,d.current_assistant_id AS current_assistant,
  coalesce(nullif(c.agent_alias,''),c.name) AS current_assistant_name,d.owner_id AS owner,u.username AS owner_name,
  d.esp_startup_video_url,d.esp_last_seen,d.created_at,d.updated_at FROM esp32_device d
  LEFT JOIN users_user u ON d.owner_id=u.id LEFT JOIN characters_character c ON c.id=d.current_assistant_id AND c.creator_id=d.owner_id`
function display(row:Row,bus:DeviceBus,agent=false) {
  const v=present(row,['esp_capabilities'])
  if (!bus.active(Number(row.id)) && v.esp_status==='online') v.esp_status='offline'
  if (typeof v.esp_last_seen==='string') v.esp_last_seen=v.esp_last_seen.replace(' ','T').replace(/(?<!Z)$/,'Z')
  if (agent) return {id:v.id,name:v.esp_device_name,model:v.esp_model,device_type:v.esp_device_type,
    firmware_version:v.esp_firmware_version,protocol_version:v.esp_protocol_version,capabilities:v.esp_capabilities,
    status:v.esp_status,last_seen:v.esp_last_seen}
  return {...v,status_display:v.esp_status==='online'?'在线':'离线',device_type_display:types[String(row.esp_device_type) as keyof typeof types]}
}
function list(ctx:DeviceContext,agent:boolean,action?:string) {
  const {db,user,bus,staff,url}=ctx
  const all=staff&&!agent&&action!=='my_devices'
  const where=' WHERE (?=1 OR d.owner_id=?)'
  const query=select+where+(agent?' ORDER BY d.id':' ORDER BY d.created_at DESC,d.id DESC')
  if (action) {
    const rows=db.prepare(query).all(Number(all),user)
      .filter(r=>action!=='online_devices'||bus.active(Number(r.id))).map(r=>display(r,bus))
    return reply({count:rows.length,results:rows})
  }
  const count=db.prepare('SELECT count(*) n FROM esp32_device d'+where).get(Number(all),user)!
  return page(url,Number(count.n),(size,start)=>db.prepare(query+' LIMIT ? OFFSET ?').all(Number(all),user,size,start).map(r=>display(r,bus,agent)))
}
function owned(db:DatabaseSync,assistant:number,owner:number) {
  return db.prepare('SELECT id FROM characters_character WHERE id=? AND creator_id=?').get(assistant,owner)
}
export function insertDevice(db:DatabaseSync,v:z.infer<typeof create>,hash:string,time:string) {
  return Number(db.prepare(`INSERT INTO esp32_device(esp_device_id,esp_device_name,esp_device_type,esp_model,
    esp_status,esp_startup_video_url,created_at,updated_at,owner_id,esp_auth_secret_hash,esp_capabilities,
    esp_firmware_version,esp_protocol_version,current_assistant_id) VALUES(?,?,?,?,'offline',?,?,?,?,?,'[]','',2,?)`)
    .run(v.esp_device_id,v.esp_device_name,v.esp_device_type??'audio_device',v.esp_model??'p4',v.esp_startup_video_url??null,
      time,time,v.owner??null,hash,v.current_assistant??null).lastInsertRowid)
}
type Provision={value:string;hash:string}
export async function provision(body:unknown,rotate:boolean) {
  const value=rotate?secret():create.parse(body).provisioning_secret??secret()
  return {value,hash:await protect(value)}
}
function register({db,body,now,bus}:DeviceContext,p:Provision) {
  const v=create.parse(body)
  if (v.owner&&!db.prepare('SELECT 1 FROM users_user WHERE id=?').get(v.owner)) return failure(400,'账号不存在。')
  if (v.current_assistant&&!owned(db,v.current_assistant,v.owner??0)) return failure(400,'角色与设备归属不一致。')
  if (db.prepare('SELECT 1 FROM esp32_device WHERE esp_device_id=?').get(v.esp_device_id)) return failure(400,'设备标识重复。')
  const id=insertDevice(db,v,p.hash,stamp(now))
  return reply({...display(db.prepare(select+' WHERE d.id=?').get(id)!,bus),provisioning_secret:p.value},201)
}
function claim({db,user,body,now,bus,after}:DeviceContext) {
  const v=z.object({code:z.string().trim().min(8).max(9)}).parse(body)
  const code=v.code.toUpperCase().replaceAll('-','')
  const state=bus.attempts.get(user)
  const recent=state&&state.until>now?state:{count:0,until:now+60000}
  if (recent.count>=5) return reply({detail:'尝试次数过多',code:'claim_rate_limited'},429)
  const row=db.prepare(`SELECT c.id,c.device_id FROM esp32_device_claim c JOIN esp32_device d ON d.id=c.device_id
    WHERE c.code_digest=? AND c.consumed=0 AND c.expires_at>? AND d.owner_id IS NULL`)
    .get(digest(bus.key,'esp32-claim-code:'+code),stamp(now))
  if (!row) {
    bus.attempts.set(user,{...recent,count:recent.count+1})
    return reply({detail:'认领码无效或已过期',code:'claim_invalid'},400)
  }
  const id=Number(row.device_id)
  const current=db.prepare(`SELECT c.id FROM characters_character c LEFT JOIN user_agent_settings s ON c.creator_id=s.user_id
    WHERE c.creator_id=? ORDER BY (s.default_character_id=c.id) DESC,c.id LIMIT 1`).get(user)
  db.prepare('UPDATE esp32_device_claim SET consumed=1,claimed_at=?,claimed_by_id=? WHERE id=?').run(stamp(now),user,row.id!)
  db.prepare('UPDATE esp32_device_session SET ended_at=? WHERE device_id=? AND connected=0 AND ended_at IS NULL').run(stamp(now),id)
  db.prepare('UPDATE esp32_device SET owner_id=?,current_assistant_id=?,updated_at=? WHERE id=?').run(user,current?.id??null,stamp(now),id)
  const device=db.prepare(select+' WHERE d.id=?').get(id)!
  bus.attempts.delete(user)
  after(()=>bus.send(id,'event','auth','claim.completed',{device_id:device.esp_device_id,owner_name:device.owner_name,
    character_id:device.current_assistant,assistant_name:device.current_assistant_name??''}))
  return reply(display(device,bus))
}
function remove(ctx:DeviceContext,id:number) {
  const {db,bus,after}=ctx
  for (const table of ['esp32_call_lease','esp32_call_invite','esp32_device_command','esp32_device_session','esp32_device_claim'])
    db.prepare('DELETE FROM '+table+' WHERE device_id=?').run(id)
  db.prepare('DELETE FROM esp32_device WHERE id=?').run(id)
  after(()=>bus.close(id))
  return reply(null,204)
}
function edit(ctx:DeviceContext,row:Row) {
  const {db,method,body,bus,now}=ctx
  const v=(method==='PATCH'?config.partial():config).parse(body)
  if (v.current_assistant&&!owned(db,v.current_assistant,Number(row.owner))) return failure(400,'角色归属错误。')
  db.prepare(`UPDATE esp32_device SET esp_device_name=?,esp_device_type=?,esp_model=?,esp_startup_video_url=?,
    current_assistant_id=?,updated_at=? WHERE id=?`).run(v.esp_device_name??row.esp_device_name!,v.esp_device_type??row.esp_device_type!,
      v.esp_model??row.esp_model!,v.esp_startup_video_url===undefined?row.esp_startup_video_url!:v.esp_startup_video_url,
      v.current_assistant===undefined?row.current_assistant!:v.current_assistant,stamp(now),row.id!)
  return reply(display(db.prepare(select+' WHERE d.id=?').get(row.id!)!,bus))
}
const wrong=()=>failure(405,'请求方法不允许。')
const denied=()=>failure(403,'需要管理员权限。')
function detail(ctx:DeviceContext,id:number,agent:boolean,action?:string,p?:Provision) {
  const {db,bus,user,staff,now,method,after}=ctx
  const row=db.prepare(select+' WHERE d.id=? AND (d.owner_id=? OR ?=1)').get(id,user,Number(staff&&!agent))
  if (!row) return failure(404,'设备不存在。')
  if (!action&&method==='GET') return reply(display(row,bus,agent))
  if (agent) return wrong()
  if (!action&&method==='DELETE') return staff?remove(ctx,id):denied()
  if (!action&&['PATCH','PUT'].includes(method)) return edit(ctx,row)
  if (method!=='POST') return wrong()
  return changeOwner(ctx,id,row,action,p)
}
function changeOwner(ctx:DeviceContext,id:number,row:Row,action?:string,p?:Provision) {
  const {db,bus,staff,now,after}=ctx
  if (action==='rotate_secret'&&staff&&p) {
    revoke(db,id,stamp(now))
    db.prepare('UPDATE esp32_device SET esp_auth_secret_hash=? WHERE id=?').run(p.hash,id)
    after(()=>bus.close(id))
    return reply({device_id:row.esp_device_id,provisioning_secret:p.value})
  }
  if (action!=='unclaim') return denied()
  if (!row.owner) return reply({code:'unclaim_invalid',detail:'设备尚未认领'},400)
  detach(db,id,stamp(now))
  const code=claimCode(db,bus.key,id,now)
  after(()=>bus.send(id,'event','auth','claim.required',code))
  return reply({device_id:row.esp_device_id,status:'unclaimed',claim_expires_in:code.expires_in})
}

export function deviceRequest(ctx:DeviceContext,p?:Provision) {
  const {method,url,staff}=ctx
  const agent=agentDevices.exec(url.pathname)
  const route=hardware.exec(url.pathname)
  if (agent&&url.pathname.includes('/commands/')) return commands(ctx,agent[2])
  const id=agent?.[1]??route?.[2]
  if (id) return detail(ctx,positive.parse(id),!!agent,route?.[3],p)
  const action=route?.[1]
  if (action==='claim') return method==='POST'?claim(ctx):wrong()
  if (method==='GET') return list(ctx,!!agent,action)
  if (!agent&&!action&&method==='POST') return staff&&p?register(ctx,p):denied()
  return wrong()
}
