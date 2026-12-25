import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { stamp } from '../external-service/index.ts'
import { error,number,ok,type Bot } from './ownership.ts'

const rule=z.object({target_type:z.enum(['user','group']),target_qq_number:number,
  effect:z.enum(['allow','deny','inherit']).optional(),note:z.string().trim().max(200).default(''),
  permission_level:z.enum(['none','allowed','admin','super_admin','blocked']).optional()})
export function access(db:DatabaseSync,id:number,type:string,qq:string) {
  const row=db.prepare('SELECT * FROM qq_bot_access_rule WHERE bot_id=? AND target_type=? AND target_qq_number=?').get(id,type,qq)
  return {target_type:type,target_qq_number:qq,permission_level:row?.permission_level??'none',
    access_effect:row?.effect??'inherit',approved:row?.effect==='allow',access_source:row?'rule':'unspecified',
    access_reason:row?.note||'',note:row?.note??''}
}
export function updateRule(db:DatabaseSync,id:number,raw:unknown) {
  const v=rule.parse(raw)
  const level=v.permission_level??({allow:'allowed',deny:'blocked',inherit:'none'} as const)[v.effect!]
  if (!level||level==='super_admin'&&v.target_type!=='user') return error('权限级别无效')
  const args=[id,v.target_type,v.target_qq_number]
  const time=stamp(Date.now())
  if (level==='super_admin') db.prepare(`UPDATE qq_bot_access_rule SET permission_level='admin',updated_at=?
    WHERE bot_id=? AND permission_level='super_admin'`).run(time,id)
  db.prepare('DELETE FROM qq_bot_access_rule WHERE bot_id=? AND target_type=? AND target_qq_number=?').run(...args)
  if (level!=='none') db.prepare(`INSERT INTO qq_bot_access_rule(bot_id,target_type,target_qq_number,effect,note,
    permission_level,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)`).run(...args,level==='blocked'?'deny':'allow',v.note,level,time,time)
  return ok(access(db,id,v.target_type,v.target_qq_number))
}
export function mapping(db:DatabaseSync,id:number) {
  const allowed=db.prepare("SELECT target_type,target_qq_number FROM qq_bot_access_rule WHERE bot_id=? AND effect='allow'").all(id)
  const list=(type:string)=>allowed.filter(a=>a.target_type===type).map(a=>String(a.target_qq_number))
  return {contacts:list('user'),groups:list('group')}
}
export function authorize(db:DatabaseSync,id:number,raw:unknown) {
  const request=z.object({user_id:z.coerce.string().regex(/^\d{1,20}$/),group_id:z.preprocess(v=>v??'',z.coerce.string().regex(/^(?:\d{1,20})?$/)),
    target_qq:z.preprocess(v=>v??'',z.coerce.string()),capability:z.enum(['chat','read','admin','super_admin','group_agent']).default('chat')}).safeParse(raw)
  const deny=(reason:string)=>({approved:false,code:'FORBIDDEN',reason})
  if (!request.success) return deny('INVALID_REQUEST')
  const v=request.data
  const user=access(db,id,'user',v.user_id)
  const group=v.group_id?access(db,id,'group',v.group_id):undefined
  if (user.access_effect==='deny'||group?.access_effect==='deny') return deny('BLOCKED')
  if (!user.approved&&!group?.approved) return deny('NOT_AUTHORIZED')
  return check(db,id,v,user,!!group?.approved,deny)
}
function check(db:DatabaseSync,id:number,v:{capability:string;target_qq:string;user_id:string;group_id:string},
  user:ReturnType<typeof access>,approved:boolean,deny:(reason:string)=>{approved:boolean;code:string;reason:string}) {
  const admin=user.approved&&['admin','super_admin'].includes(String(user.permission_level))
  if ((v.capability==='admin'||v.target_qq&&v.target_qq!==v.user_id)&&!admin) return deny('ADMIN_REQUIRED')
  if (v.capability==='super_admin'&&(!admin||user.permission_level!=='super_admin')) return deny('SUPER_ADMIN_REQUIRED')
  if (v.capability==='group_agent') {
    const enabled=db.prepare(`SELECT 1 FROM qq_bot_automation_rule WHERE bot_id=? AND enabled=1 AND kind='group_agent'
      AND target_type='group' AND target_id=?`).get(id,v.group_id)
    if (!enabled||!approved||v.target_qq) return deny('GROUP_AGENT_NOT_AUTHORIZED')
  }
  return {approved:true,code:'ALLOWED'}
}
export function management(db:DatabaseSync,bot:Bot|undefined,defaultId:number|null,connected:boolean,base:string) {
  const permissions={admins:[] as unknown[],allowed_contacts:[] as unknown[],allowed_groups:[] as unknown[],blacklist:[] as unknown[]}
  const initial={permissions,bot_id:bot?.id??null,default_bot_id:defaultId,is_default:bot?.id===defaultId,
    access:{},default_send_target:null,recent_messages:[],favorability:[],diagnostics:{}}
  if (!bot) return ok(initial)
  const rules=db.prepare('SELECT * FROM qq_bot_access_rule WHERE bot_id=?').all(bot.id)
  function decorate(key:string,type:string) {
    const values=JSON.parse(String(bot![key])) as Array<Record<string,unknown>|string>
    const contacts=new Map<string,Record<string,unknown>>()
    for (const v of values) {
      const obj=typeof v==='object'&&v?v:{id:v}
      const qq=String(obj.qq_number??obj.group_id??obj.user_id??obj.qq??obj.id??'')
      if (qq) contacts.set(qq,obj)
    }
    for (const row of rules) if (row.target_type===type&&!contacts.has(String(row.target_qq_number))) contacts.set(String(row.target_qq_number),{})
    return Array.from(contacts,([qq,entry])=>({...entry,id:qq,subtitle:String(entry.remark??qq),qq_number:qq,name:String(entry.name??entry.nickname??entry.group_name??qq),
      ...access(db,bot!.id,type,qq)}))
  }
  const contacts=decorate('qq_contacts','user'),groups=decorate('qq_groups','group')
  permissions.allowed_contacts=contacts
  permissions.allowed_groups=groups
  permissions.admins=contacts.filter(c=>c.approved&&['admin','super_admin'].includes(String(c.permission_level)))
  permissions.blacklist=[...contacts,...groups].filter(c=>c.access_effect==='deny')
  const target=contacts.find(c=>c.approved&&c.permission_level==='super_admin')
  const sessions=db.prepare('SELECT count(*) n FROM qq_bot_chat_session WHERE bot_id=?').get(bot.id)!.n
  const messages=db.prepare('SELECT count(*) n FROM qq_bot_chat_message m JOIN qq_bot_chat_session s ON s.id=m.session_id WHERE s.bot_id=?').get(bot.id)!.n
  return ok({...initial,default_send_target:target??null,access:{botcore_connected:connected,napcat_state:'unknown',
    napcat_webui_url:'http://127.0.0.1:6099/webui',onebot_ws_url:'ws://127.0.0.1:3001',
    moncore_bot_ws_url:base.replace(/^http/,'ws')+'/ws/qq_devices/bot/'+bot.bot_id+'/'},
    diagnostics:{bot_online:connected&&bot.status==='online',sessions,messages,favorability_profiles:0,last_seen:bot.last_seen}})
}
