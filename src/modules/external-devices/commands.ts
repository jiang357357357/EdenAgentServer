import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import type { DeviceBus } from './types.ts'
import { failure, positive, present, reply, stamp, type RequestContext } from '../external-service/index.ts'
import { uuid } from './security.ts'

type Context=RequestContext & {bus:DeviceBus;after:(effect:()=>void)=>void}
type Row=Record<string,SQLOutputValue>
const ranges={
  character:z.number().int().positive().max(2147483647),brightness:z.number().int().min(10).max(100),
  volume:z.number().int().min(0).max(100),timeout:z.number().refine(n=>[0,15,30,60,120].includes(n)),
  dnd:z.number().int().min(0).max(1),wallpaper:z.number().int().min(0).max(2),restart:z.literal(1)
}
const text=(n:number)=>z.string().trim().min(1).max(n)
const actor=z.number().int().positive().safe().optional()
const options={
  'device.status':z.object({}).strict(),
  'device.set':z.object({setting:z.enum(['character','brightness','volume','timeout','dnd','wallpaper','restart']),
    value:z.number()}).strict().refine(v=>ranges[v.setting].safeParse(v.value).success),
  'message.send':z.object({text:text(1000),character_id:actor}).strict(),
  'notification.show':z.object({title:text(80).default('提示'),text:text(300),character_id:actor,
    duration_ms:z.number().int().min(1000).max(60000).default(5000)}).strict(),
  'call.start':z.object({character_id:actor,world_id:actor,reason:text(200).optional(),title:text(200).optional(),
    current_situation:text(1000).optional(),suggested_opening:text(300).optional(),text:text(300).optional()}).strict()
}
const input=z.object({device_id:positive,action:z.enum(['device.status','device.set','message.send','notification.show','call.start']),
  arguments:z.record(z.string(),z.unknown()).default({}),request_id:text(200),ttl_seconds:positive.pipe(z.number().max(30)).default(10)})
type Command=z.infer<typeof input>
type Args=Record<string,unknown>
function callInfo(args:Args) {
  const handoff=Object.fromEntries(Object.entries({reason:args.reason??args.title,current_situation:args.current_situation,
    suggested_opening:args.suggested_opening??args.text}).filter(([,value])=>value!==undefined))
  return Object.keys(handoff).length?{handoff}:{}
}
function details({db,user}:Context,id:string,created?:boolean) {
  const row=db.prepare('SELECT * FROM esp32_device_command WHERE owner_id=? AND id=?').get(user,id)
  if (!row) return reply({code:'command_not_found',detail:'命令不存在'},404)
  const {owner_id,...data}=present(row,['arguments','result'])
  const call=db.prepare(`SELECT status,expires_at,answered_at,ended_at,ended_reason FROM esp32_call_invite
    WHERE command_id=? AND owner_id=?`).get(id,user)
  return reply({...data,id:uuid(id),created,call:call?present(call):null},created?202:200)
}
function same(existing:Row,cmd:Command,args:Args,domain:string,action:string) {
  if (existing.domain!==domain||existing.action!==action||existing.device_id!==cmd.device_id) return false
  const old=JSON.parse(String(existing.arguments))
  if (domain==='call') return (!args.character_id||args.character_id===old.character_id)&&isDeepStrictEqual(old.handoff,callInfo(args).handoff)
  delete old.sender_name
  if (!args.character_id) delete old.character_id
  return isDeepStrictEqual(old,args)
}
function expire(db:DatabaseSync,now:string) {
  db.prepare(`UPDATE esp32_device_command SET status='timed_out',completed_at=?,error_message='timeout'
    WHERE status='accepted' AND expires_at<=?`).run(now,now)
  db.prepare(`UPDATE esp32_call_invite SET status='missed',ended_at=?,ended_reason='timeout'
    WHERE status IN ('pending','ringing') AND expires_at<=?`).run(now,now)
}
function enrich(ctx:Context,cmd:Command,device:Row,args:Args,id:string) {
  const {db,user}=ctx
  if (cmd.action.startsWith('device.')&&args.setting!=='character') return args
  const key=Number(args.setting==='character'?args.value:args.character_id??device.current_assistant_id)
  const character=db.prepare('SELECT id,name,agent_alias FROM characters_character WHERE creator_id=? AND id=?').get(user,key)
  if (!character) return
  if (args.setting==='character') return args
  const name=character.agent_alias||character.name
  if (cmd.action==='call.start') return {character_id:key,caller_name:name,invite_id:id,expires_in:cmd.ttl_seconds,...callInfo(args)}
  return {...args,character_id:key,sender_name:name}
}
function issue(ctx:Context,cmd:Command,domain:string,action:string,args:Args) {
  const {db,user,now,bus,after}=ctx
  const device=cmd.device_id, id=randomUUID(), key=id.replaceAll('-','')
  const time=stamp(now),expires=stamp(now+cmd.ttl_seconds*1000)
  const row=db.prepare('SELECT * FROM esp32_device WHERE id=? AND owner_id=?').get(device,user)
  if (!row) return reply({code:'device_not_found',detail:'设备不存在'},404)
  const existing=db.prepare('SELECT * FROM esp32_device_command WHERE owner_id=? AND request_id=?').get(user,cmd.request_id)
  if (existing) return same(existing,cmd,args,domain,action)?details(ctx,String(existing.id),false)
    :reply({code:'request_conflict',detail:'请求编号已用于另一条设备命令'},400)
  const capabilities=JSON.parse(String(row.esp_capabilities))
  if (!Array.isArray(capabilities)||!capabilities.includes('control.'+domain+'.'+action))
    return reply({code:'unsupported_capability',detail:'设备未声明该能力'},400)
  if (!bus.active(device)) return reply({code:'device_offline',detail:'设备当前不在线'},409)
  const effective:Args|undefined=enrich(ctx,cmd,row,args,id)
  if (!effective) return failure(400,'角色不可用。')
  if (domain==='call'&&db.prepare(`SELECT 1 FROM esp32_call_invite WHERE device_id=?
    AND status IN ('pending','ringing','accepted','active')`).get(device)) return reply({code:'call_busy',detail:'已有通话'},400)
  db.prepare(`INSERT INTO esp32_device_command(id,domain,action,arguments,status,request_id,result,error_code,error_message,
    expires_at,created_at,device_id,owner_id) VALUES(?,?,?,?,'accepted',?,'{}',0,'',?,?,?,?)`)
    .run(key,domain,action,JSON.stringify(effective),cmd.request_id,expires,time,device,user)
  if (domain==='call') db.prepare(`INSERT INTO esp32_call_invite(assistant_id,character_id,status,expires_at,created_at,
    ended_reason,command_id,device_id,owner_id) VALUES(?,?,'pending',?,?,'',?,?,?)`)
    .run(Number(effective.character_id),Number(effective.character_id),expires,time,key,device,user)
  if (args.setting==='character') {
    db.prepare('UPDATE esp32_device SET current_assistant_id=? WHERE id=?').run(Number(args.value),device)
    const name=db.prepare('SELECT name FROM characters_character WHERE id=?').get(Number(args.value))!.name
    db.prepare("UPDATE esp32_device_command SET status='succeeded',completed_at=?,result=? WHERE id=?")
      .run(time,JSON.stringify({character_id:args.value,character_name:name}),key)
  } else {
    const {handoff,...wire}=effective
    after(()=>bus.send(device,'req',domain,action,wire,id))
  }
  return details(ctx,key,true)
}

export function commands(ctx:Context,id?:string) {
  expire(ctx.db,stamp(ctx.now))
  if (id&&ctx.method==='GET') return details(ctx,id.replaceAll('-',''))
  if (id||ctx.method!=='POST') return failure(405,'请求方法不允许。')
  const cmd=input.parse(ctx.body)
  const args=options[cmd.action].parse(cmd.arguments)
  const [domain,action]=cmd.action.split('.') as [string,string]
  return issue(ctx,cmd,domain,action==='start'?'incoming':action==='send'?'receive':action,args)
}

export function acknowledge(db:DatabaseSync,device:number,id:string,ok:boolean,data:unknown,code:number,msg:string) {
  const time=stamp(Date.now()),key=id.replaceAll('-','')
  const updated=db.prepare(`UPDATE esp32_device_command SET status=?,result=?,error_code=?,error_message=?,completed_at=?
    WHERE device_id=? AND id=? AND status='accepted' AND expires_at>? AND owner_id=(SELECT owner_id FROM esp32_device WHERE id=?)`)
    .run(ok?'succeeded':'failed',JSON.stringify(data),code,msg.slice(0,256),time,device,key,time,device)
  if (updated.changes) db.prepare(`UPDATE esp32_call_invite SET status=?,ended_at=? WHERE command_id=? AND status='pending'`)
    .run(ok?'ringing':'failed',ok?null:time,key)
}
