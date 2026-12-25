import { createHash,randomUUID } from 'node:crypto'
import type { DatabaseSync,SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { stamp } from '../external-service/index.ts'
import type { Bot } from './ownership.ts'
import { access } from './access.ts'
import type { QqBus } from './types.ts'

const payload=z.object({time:z.number().optional(),peer_id:z.coerce.string().optional(),post_type:z.enum(['notice','meta_event','request']),self_id:z.coerce.string(),
  notice_type:z.string().optional(),request_type:z.enum(['friend','group']).optional(),meta_event_type:z.string().optional(),
  flag:z.string().max(1024).optional(),comment:z.string().max(4096).optional(),sub_type:z.string().optional(),
  user_id:z.coerce.string().optional(),group_id:z.coerce.string().optional(),target_id:z.coerce.string().optional(),
  file:z.object({name:z.string().max(512),size:z.number()}).optional()}).passthrough()
const event=z.object({event_id:z.string().min(1).max(128),event:payload})
type Event=z.infer<typeof payload>
type Row=Record<string,SQLOutputValue>
function matches(rule:Row,v:Event,bot:Bot) {
  const opts=JSON.parse(String(rule.options))
  if (rule.target_type==='group'?v.group_id!==rule.target_id:v.group_id||v.user_id!==rule.target_id) return false
  if (rule.kind==='poke_reply') return v.user_id!==bot.bot_id&&v.notice_type==='notify'&&v.sub_type==='poke'&&v.target_id===bot.bot_id
  if (rule.kind==='welcome') return v.notice_type==='group_increase'&&v.user_id!==bot.bot_id
  if (rule.kind==='group_file_notice') return !!v.file&&v.notice_type==='group_upload'
  return requestMatch(v,rule,opts)
}
function requestMatch(v:Event,rule:Row,opts:{comment_equals?:string;user_ids:string[]}) {
  if (v.post_type!=='request'||opts.comment_equals!==undefined&&opts.comment_equals!==v.comment) return false
  if (rule.kind==='friend_request') return v.request_type==='friend'
  return rule.kind==='group_request'&&v.request_type==='group'&&opts.user_ids.includes(String(v.user_id))
}
function enqueue(db:DatabaseSync,bot:Bot,id:number,v:Event,time:string) {
  if (!fresh(v)) return
  for (const rule of db.prepare('SELECT * FROM qq_bot_automation_rule WHERE bot_id=? AND enabled=1').all(bot.id)) {
    if (!matches(rule,v,bot)) continue
    const recent=db.prepare('SELECT 1 FROM qq_bot_event_delivery WHERE rule_id=? AND created_at>?')
      .get(rule.id!,stamp(Date.now()-1000*Number(rule.cooldown_seconds)))
    if (recent) continue
    db.prepare(`INSERT INTO qq_bot_event_delivery(event_id,rule_id,rule_name,rule_snapshot,request_id,status,detail,created_at,updated_at)
      VALUES(?,?,?,?,?,'pending','',?,?)`).run(id,rule.id!,rule.name!,JSON.stringify(rule),randomUUID(),time,time)
  }
}
function fresh(v:Event) {
  const age=Date.now()/1000-(v.time??0)
  return age>=-60&&age<=(v.post_type==='request'?86400:600)
}
function prune(db:DatabaseSync,id:number) {
  const stale=`SELECT id FROM qq_bot_event WHERE bot_id=? AND received_at<? UNION ALL
    SELECT id FROM (SELECT id FROM qq_bot_event WHERE bot_id=? ORDER BY id DESC LIMIT -1 OFFSET 4096)`
  const args=[id,stamp(Date.now()-604800000),id]
  db.prepare('DELETE FROM qq_bot_event_delivery WHERE event_id IN ('+stale+')').run(...args)
  db.prepare('DELETE FROM qq_bot_event WHERE id IN ('+stale+')').run(...args)
}
export function ingest(db:DatabaseSync,bot:Bot,raw:unknown) {
  const {event_id,event:v}=event.parse(raw)
  prune(db,bot.id)
  if (v.self_id!==bot.bot_id||v.post_type==='request'&&(!v.flag||!v.request_type)) throw Error('无效事件')
  const key=v.post_type==='request'?createHash('sha256').update(v.request_type+':'+v.flag).digest('hex'):''
  const prior=db.prepare("SELECT 1 FROM qq_bot_event WHERE bot_id=? AND (event_id=? OR (request_key<>'' AND request_key=?))")
    .get(bot.id,event_id,key)
  if (!prior) {
    const now=stamp(Date.now())
    const id=db.prepare(`INSERT INTO qq_bot_event(bot_id,event_id,payload,post_type,event_type,request_kind,request_key,handling,
      action_request_id,received_at,updated_at) VALUES(?,?,?,?,?,?,?,'pending','',?,?)`).run(bot.id,event_id,JSON.stringify(v),
      v.post_type,v.notice_type??v.request_type??v.meta_event_type??'',v.request_type??'',key,now,now).lastInsertRowid
    enqueue(db,bot,Number(id),v,now)
    prune(db,bot.id)
  }
  return {command:'napcatEventAck',subCommand:'success',data:{event_id,self_id:bot.bot_id,status:prior?'duplicate':'stored',code:''}}
}
function build(db:DatabaseSync,bot:Bot,row:Row,v:Event) {
  const request_id=row.request_id
  if (access(db,bot.id,'user',String(v.user_id)).access_effect==='deny') return
  if (v.post_type==='request') {
    const group=v.request_type==='group'
    const action=group?'set_group_add_request':'set_friend_add_request'
    const params={flag:v.flag,approve:true,...(group?{sub_type:v.sub_type}:{})}
    const change=db.prepare("UPDATE qq_bot_event SET action_request_id=?,handling='processing' WHERE id=? AND handling='pending'")
      .run(request_id!,row.event_id!)
    if (change.changes===1) return {command:'napcatActionHost',subCommand:'execute',data:{request_id,action,params,expected_bot_id:bot.bot_id}}
    return
  }
  const opts=JSON.parse(String(row.options))
  if (!access(db,bot.id,String(row.target_type),String(row.target_id)).approved) return
  if (row.kind==='poke_reply'&&opts.mode==='agent') return {command:'wake',data:{request_id}}
  if (!opts.message) return
  const vars:Record<string,unknown>={user_id:v.user_id,group_id:v.group_id,file_name:v.file?.name,file_size:v.file?.size}
  const content=String(opts.message).replace(/\{(\w+)\}/g,(_,key)=>String(vars[key]??''))
  return {command:'sendMessageHost',subCommand:'send',data:{request_id,target_type:row.target_type,target_qq_number:row.target_id,content,metadata:{}}}
}
type Tx=<T>(fn:(db:DatabaseSync)=>T)=>T
function next(db:DatabaseSync,bot:Bot) {
  const row=db.prepare(`SELECT d.id,d.event_id,d.request_id,d.rule_id,r.updated_at,e.payload,r.kind,r.options,r.target_type,r.target_id
    FROM qq_bot_event_delivery d JOIN qq_bot_event e ON e.id=d.event_id JOIN qq_bot_automation_rule r ON d.rule_id=r.id
    WHERE e.bot_id=? AND d.status='pending' AND r.enabled=1 ORDER BY d.id LIMIT 1`).get(bot.id)
  if (!row) return
  const v=payload.parse(JSON.parse(String(row.payload)))
  const frame=fresh(v)&&matches(row,v,bot)?build(db,bot,row,v):undefined
  db.prepare('UPDATE qq_bot_event_delivery SET status=?,updated_at=? WHERE id=?').run(frame?'processing':'skipped',stamp(Date.now()),row.id!)
  return {row,frame}
}
type Wake=(data:Record<string,unknown>,current:()=>boolean)=>Promise<string>
async function poke(tx:Tx,bot:Bot,bus:QqBus,row:Row,wake:Wake) {
  const v=payload.parse(JSON.parse(String(row.payload)))
  const current=()=>tx(db=>!!db.prepare('SELECT 1 FROM qq_bot_automation_rule WHERE id=? AND bot_id=? AND enabled=1 AND updated_at=?')
    .get(row.rule_id!,bot.id,row.updated_at!))
  const request_id=String(row.request_id),group=row.target_type==='group'
  const metadata={sender_user_id:v.user_id,onebot_message_id:request_id,group_agent_trigger:true}
  const content=await wake({request_id,metadata,qq_number:row.target_id,is_group:group,content:'我刚刚戳了戳你，请简短回应。'},current)
  if (!current()||!content) return {}
  const data={request_id,target_type:row.target_type,target_qq_number:row.target_id,content:content.slice(0,4000),metadata:{}}
  return bus.request(bot.id,'sendMessageBot',request_id,[{command:'sendMessageHost',subCommand:'send',data}],current)
}
export async function resume(tx:Tx,bot:Bot,bus:QqBus,wake:Wake) {
  while (bus.online(bot.id)) {
    const item=tx(db=>next(db,bot))
    if (!item) return
    if (!item.frame) continue
    const {row,frame}=item
    const request=String(row.request_id)
    const action=frame.command==='napcatActionHost'
    const ack:Record<string,unknown>=frame.command==='wake'?await poke(tx,bot,bus,row,wake).catch(()=>({status:'failed'}))
      :await bus.request(bot.id,action?'napcatActionBot':'sendMessageBot',request,[frame])
    const status=ack.status===(action?'success':'sent')?'success':ack.status==='failed'?'failed':'unknown'
    tx(db=>{
      db.prepare('UPDATE qq_bot_event_delivery SET status=?,updated_at=? WHERE id=? AND request_id=?')
        .run(status,stamp(Date.now()),row.id!,request)
      if (action) db.prepare('UPDATE qq_bot_event SET handling=?,updated_at=? WHERE bot_id=? AND action_request_id=?')
        .run(status,stamp(Date.now()),bot.id,request)
    })
  }
}
