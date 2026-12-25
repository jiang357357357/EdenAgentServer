import { z } from 'zod'
import { positive,reply,stamp,type RequestContext,type Result } from '../external-service/index.ts'
import { base,botNumber,error,find,insert,missing,ok,pairing,selected,serialize,setDefault,wrong,type Bot } from './ownership.ts'
import { management,mapping,updateRule } from './access.ts'
import { events,history } from './history.ts'
import { automation,checkedSettings } from './settings.ts'
import { outgoing,capabilities } from './delivery.ts'
import { cards } from './cards.ts'
import { schedule } from './profile.ts'
import { nonebot } from './nonebot.ts'

export const root='/api/devices/qq_bot/'
export const qqPath=/^\/api\/devices\/qq_bot\/(?:(create|search|statistics|management|pairing\/create|actions\/execute|nonebot\/(?:message\/(?:store|reply)|role\/info))\/|(\d+)\/(?:(update|delete|status|default|access-rule|sync-info|messages|events|automation|agent-settings|actions(?:\/(?:execute|capabilities))?|send-message|send-file|file-friend|qzone\/publish|card-(?:style|preview|image))\/)?)?$/
import type { QqContext } from './types.ts'
const profile=z.object({bot_name:z.string().trim().max(100),avatar_url:z.string().url().max(500).or(z.literal('')),
  signature:z.string().max(4096),keywords:z.array(z.string().max(256)).max(256),status:z.enum(['online','offline','error']),
  agent_tool_progress_enabled:z.boolean(),agent_reply_card_enabled:z.boolean(),agent_prompt_mode_enabled:z.boolean(),
  agent_reply_length:z.enum(['short','medium','long']),agent_tts_mode:z.enum(['none','text_only','all']),
  assistant:positive.nullable(),character:positive.nullable()}).partial()
function edit(ctx:QqContext,bot?:Bot) {
  const {db,user,body,now,bus}=ctx
  const values=profile.parse(body)
  for (const key of [values.assistant,values.character]) {
    if (key&&!db.prepare('SELECT 1 FROM characters_character WHERE creator_id=? AND id=?').get(user,key)) return error('角色不可用')
  }
  if (values.status==='online'&&(!bot||!bus.online(bot.id))) return error('机器人尚未连接')
  if ('owner' in (body as object)) return error('不能通过资料编辑转移账号',403)
  let current=bot
  if (!current) {
    const qq=z.object({bot_id:botNumber}).parse(body).bot_id
    if (db.prepare('SELECT 1 FROM qq_bot WHERE bot_id=?').get(qq)) return error('机器人 ID 已存在')
    current=insert(db,user,qq)
  }
  const cols=Object.keys(values).map(k=>(['assistant','character'].includes(k)?k+'_id':k)+'=?')
  cols.push('updated_at=?')
  const args=Object.values(values).map(v=>Array.isArray(v)?JSON.stringify(v):typeof v==='boolean'?Number(v):v??null)
  db.prepare('UPDATE qq_bot SET '+cols.join(',')+' WHERE owner_id=? AND id=?').run(...args,stamp(now),user,current.id)
  const updated=find(db,user,current.id)!
  if (updated.character_id!==bot?.character_id) schedule(ctx,updated)
  if (values.keywords) ctx.after(()=>bus.push(updated.id,{command:'keywordsBot',subCommand:'success',data:{keywords:values.keywords}}))
  return ok(serialize(updated,selected(db,user)),bot?200:201)
}
function remove(ctx:QqContext,id:number) {
  const {db,bus,after}=ctx
  db.prepare('UPDATE qq_bot_user_setting SET default_bot_id=NULL WHERE default_bot_id=?').run(id)
  db.prepare('DELETE FROM qq_bot_event_delivery WHERE event_id IN (SELECT id FROM qq_bot_event WHERE bot_id=?)').run(id)
  for (const table of ['qq_bot_group_input','qq_bot_group_memory_segment','qq_bot_chat_message'])
    db.prepare('DELETE FROM '+table+' WHERE session_id IN (SELECT id FROM qq_bot_chat_session WHERE bot_id=?)').run(id)
  for (const table of ['access_rule','automation_rule','chat_favorability','chat_session','device_credential',
    'event','group_member','pairing_token','user_profile']) db.prepare('DELETE FROM qq_bot_'+table+' WHERE bot_id=?').run(id)
  db.prepare('DELETE FROM qq_bot WHERE owner_id=? AND id=?').run(ctx.user,id)
  after(()=>bus.drop(id))
  return ok(null)
}
function list(ctx:QqContext,action:string) {
  const {db,user,url,bus}=ctx
  const defaultId=selected(db,user)
  const query=url.searchParams
  if (action==='management') {
    const id=query.has('bot_id')?positive.parse(query.get('bot_id')):defaultId
    const bot=id?find(db,user,id):undefined
    if (id&&!bot) return missing()
    const result=management(db,bot,defaultId,!!bot&&bus.online(bot.id),ctx.base)
    if (bot) {
      const recent_messages=history(db,bot.id,new URL(ctx.base)).messages.slice(0,20)
        .map(m=>({...m,sender:String(m.sender.name??m.sender.qq_number)}))
      Object.assign((result.data as {data:object}).data,{recent_messages})
    }
    return result
  }
  const q=query.get('q')??''
  const rows=db.prepare(base+` AND (?='' OR b.status=?) AND (?='' OR instr(b.bot_name,?) OR instr(b.bot_id,?)
    OR instr(b.qq_nickname,?)) ORDER BY b.last_seen DESC,b.id DESC`)
    .all(user,query.get('status')??'',query.get('status')??'',q,q,q,q) as Bot[]
  if (action==='statistics') {
    const count=(value:string)=>rows.filter(r=>r.status===value).length
    return ok({total_bots:rows.length,online_bots:count('online'),offline_bots:count('offline'),error_bots:count('error'),
      online_rate:rows.length?Math.round(count('online')*10000/rows.length)/100:0})
  }
  const summary=['true','1','yes'].includes(query.get('summary')??'')
  const data=rows.map(row=>summary?{id:String(row.id),bot_id:row.bot_id,bot_name:row.bot_name,qq_nickname:row.qq_nickname,
    status:row.status,is_default:row.id===defaultId}:serialize(row,defaultId))
  return reply({success:true,data,count:data.length,default_bot_id:defaultId})
}
function post(ctx:QqContext,bot:Bot,action:string) {
  const {db,bus,user,body}=ctx
  if (action==='default') {
    setDefault(db,user,bot.id)
    return reply({success:true,data:serialize(bot,bot.id),default_bot_id:bot.id})
  }
  if (action==='status') {
    const status=z.object({status:z.enum(['online','offline','error'])}).parse(body)
    return edit({...ctx,body:status},bot)
  }
  if (action==='sync-info') {
    if (!bus.online(bot.id)) return error('机器人未连接',409)
    ctx.after(()=>bus.push(bot.id,{command:'sync_bot_info',data:{}}))
    return ok({requested:true})
  }
  if (action==='access-rule') {
    const result=updateRule(db,bot.id,body)
    const data=mapping(db,bot.id)
    if (result.status===200) ctx.after(()=>bus.push(bot.id,{command:'mappingBot',subCommand:'success',data}))
    return result
  }
  return wrong()
}
function item(ctx:QqContext,bot:Bot,action:string) {
  const {method}=ctx
  if (action==='automation') return automation(ctx,bot)
  if (action==='agent-settings') return checkedSettings(ctx,bot)
  if (action.startsWith('card-')) return cards(ctx,bot,action)
  if (['send-message','file-friend','send-file','qzone/publish','actions/execute'].includes(action)) return outgoing(ctx,bot,action)
  if (method==='PUT'&&action==='update') return edit(ctx,bot)
  if (method==='DELETE'&&action==='delete') return remove(ctx,bot.id)
  if (method==='POST') return post(ctx,bot,action)
  if (method!=='GET') return wrong()
  return read(ctx,bot,action)
}
function read({db,user,url}:QqContext,bot:Bot,action:string) {
  if (!action) return ok(serialize(bot,selected(db,user)))
  if (action==='messages') return ok(history(db,bot.id,url))
  if (action==='events') return events(db,bot.id,url)
  if (action==='actions'||action==='actions/capabilities') return capabilities(url)
  return wrong()
}
export type Pending=Result|(()=>Promise<Result>)
export function qqRequest(ctx:QqContext):Pending {
  const [,action,key,op]=qqPath.exec(ctx.url.pathname)!
  if (key) {
    const bot=find(ctx.db,ctx.user,positive.parse(key))
    return bot?item(ctx,bot,op??''):missing()
  }
  if (action?.startsWith('nonebot/')) return nonebot(ctx,action)
  return collection(ctx,action??'')
}
function collection(ctx:QqContext,action:string) {
  if (action==='actions/execute') {
    if (!ctx.service) return error('需要经过服务身份验证的 QQ 上下文',403)
    const {qq_context}=z.object({qq_context:z.object({bot_qq:botNumber})}).parse(ctx.body)
    const bot=ctx.db.prepare(base+' AND b.bot_id=?').get(ctx.user,qq_context.bot_qq) as Bot|undefined
    return bot?outgoing(ctx,bot,action):missing()
  }
  if (action==='pairing/create'&&ctx.method==='POST') return pairing(ctx)
  if (action==='create'&&ctx.method==='POST') return edit(ctx)
  if (ctx.method==='GET'&&['','management','statistics','search'].includes(action??'')) return list(ctx,action??'')
  return wrong()
}
