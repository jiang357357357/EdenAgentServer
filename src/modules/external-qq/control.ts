import { z } from 'zod'
import type { QqContext } from './types.ts'
import type { Channel } from './turns.ts'
import { authorize } from './access.ts'
import { checkedSettings } from './settings.ts'
import { capabilityPage,toolText } from './command-text.ts'
import { help,capabilityFor } from './help.ts'
import { error,find,number,type Bot } from './ownership.ts'
import { outgoing } from './delivery.ts'
import type { Result } from '../external-service/index.ts'

const schema=z.object({request_id:z.string().min(1).max(128),name:z.string().max(80),arguments:z.string().trim().max(24000).default(''),
  user_id:number,group_id:number.or(z.literal('')).default(''),argument_types:z.array(z.enum(['text','at'])).max(8).default([]),
  mentions:z.array(number).max(1).default([]),voice_enabled:z.boolean().optional(),reply_to_id:z.string().max(128).default('')})
type Input=z.infer<typeof schema>
const aliases=new Map([['help','帮助'],['设定','角色'],['停止','取消'],['记忆列表','记忆'],['发动态','说说'],['发说说','说说']])
function response(v:Input,content:string,extra={}) {
  return {command:'qqCommand',subCommand:'success',data:{request_id:v.request_id,name:v.name,status:'success',code:'OK',content,...extra}}
}
function resolved(v:Input,value:Result) {
  const data=value.data as {data?:unknown;error?:string}
  if (value.status!==200) return {command:'qqCommand',subCommand:'error',data:{request_id:v.request_id,name:v.name,
    status:value.status===202?'unknown':'failed',content:data.error||(value.status===202?'未确认执行结果，请先核对状态。':'操作失败，请检查参数和 QQ 连接。')}}
  return response(v,toolText(v.name,v.arguments,data.data))
}
function operation(v:Input) {
  const args=v.arguments
  if (v.name==='说说') {
    const match=/^--(公开|好友|仅自己)\s+(.+)$/.exec(args)
    if (args.startsWith('--')&&!match) throw Error('发布参数错误')
    return {content:match?.[2]??args,ugc_right:match?.[1]==='公开'?1:match?.[1]==='仅自己'?64:4}
  }
  return napcat(v.name,args)
}
function napcat(name:string,args:string) {
  if (name==='QQ事件') return {action:'__events__',params:args?{type:args}:{}}
  if (name==='QQ自动化') return {action:'__automation__',params:args?JSON.parse(args):{}}
  if (name!=='QQ操作') throw Error('未知命令')
  const [,action,params]=/^(\S+)(?:\s+(.+))?$/.exec(args)??[]
  return {action,params:params?JSON.parse(params):{}}
}
const permissions=new Map([['受限审批','restricted'],['命令审批','takeover'],['完全访问','full_access']])
const modes=new Map([['普通',false],['智能体',true]])
const settingsSchema=z.object({data:z.object({
  protocol:z.literal('qq-agent-settings.v1'),enabled:z.boolean(),eligible:z.boolean(),
  permission_mode:z.string().nullable(),version:z.string(),
})})
type Settings=z.infer<typeof settingsSchema>['data']

function settingsText(v:Input,current:Settings,changed:boolean) {
  const scope=v.group_id?'本群':'当前私聊'
  const mode=current.enabled?'智能体':'普通'
  const permission=[...permissions].find(([,code])=>code===current.permission_mode)?.[0]
  const approval=permission?'审批权限为'+permission+'。':'暂时无法读取审批设置。'
  const blocked=current.eligible?'':'请检查超级管理员和会话权限。'
  if (v.name==='权限') return blocked||(permission?scope+approval:approval)
  if (changed) return '已'+(current.enabled?'开启':'关闭')+scope+'智能体模式。'
  const summary=scope+'使用'+mode+'模式。'
  return summary+(blocked||(v.name==='状态'?approval:''))
}

function settingsCommand(ctx:QqContext,bot:Bot,v:Input) {
  const target={scope:v.group_id?'group':'user',target_qq:v.group_id||v.user_id}
  const url=new URL(ctx.url)
  for (const [key,val] of Object.entries(target)) url.searchParams.set(key,val)
  const state=checkedSettings({...ctx,url,method:'GET'},bot)
  if (typeof state==='function') throw Error('无法读取设置')
  if (state.status!==200) return resolved(v,state)
  const current=settingsSchema.parse(state.data).data
  if (!v.arguments||v.arguments==='查看'||v.name==='状态') return response(v,settingsText(v,current,false))
  return updateSettings(ctx,bot,v,current,target)
}

function updateSettings(ctx:QqContext,bot:Bot,v:Input,current:Settings,target:{scope:string;target_qq:string}) {
  const mode=v.name==='模式'
  const value=(mode?modes:permissions).get(v.arguments)
  if (value===undefined) return resolved(v,error(mode?'请使用 /模式 普通 或 /模式 智能体。':'请选择受限审批、命令审批或完全访问。'))
  if (!mode&&!current.permission_mode) return resolved(v,error('无法确认当前审批权限，未修改。'))
  const body={...target,expected_version:current.version,setting:mode?'enabled':'permission_mode',value,
    ...(mode?{}:{expected_mode:current.permission_mode})}
  const pending=checkedSettings({...ctx,method:'PUT',body},bot)
  const finish=(result:Result)=>confirmed(v,result,mode,value)
  return typeof pending==='function'?async()=>finish(await pending()):finish(pending)
}
function confirmed(v:Input,result:Result,mode:boolean,value:string|boolean) {
  if (result.status!==200) return resolved(v,result)
  const saved=settingsSchema.parse(result.data).data
  if ((mode?saved.enabled:saved.permission_mode)!==value) return resolved(v,error('未确认修改结果，请用 /状态 核对。',202))
  return response(v,settingsText(v,saved,true))
}

function management(ctx:QqContext,bot:Bot,v:Input,channel?:Channel|null) {
  const group=v.group_id,scope={user_id:String(bot.owner_id),bot_qq:bot.bot_id,contact_qq:v.user_id,...(group?{group_qq:group}:{})}
  if (v.name==='审批') {
    if (!channel||!v.reply_to_id||!['同意','拒绝'].includes(v.arguments))
      return resolved(v,error('请引用待审批消息，回复「同意」或「拒绝」。'))
    const decision=v.arguments==='同意'?'allow':'deny'
    const record=ctx.db.prepare(`SELECT m.metadata FROM qq_bot_chat_message m JOIN qq_bot_chat_session s ON s.id=m.session_id
      WHERE s.bot_id=? AND s.qq_number=? AND s.is_group=? AND m.role='assistant' AND m.external_message_id=?`)
      .get(bot.id,group||v.user_id,Number(!!group),v.reply_to_id)
    const request_id=z.uuid().safeParse(JSON.parse(String(record?.metadata??'{}'))?.permission_request_id)
    if (!request_id.success) return resolved(v,error('引用的消息不是审批请求。'))
    const result=channel.resolvePermission({...scope,request_id:request_id.data,decision})
    if (z.object({resolved:z.literal(false)}).safeParse(result).success)
      return resolved(v,error('未找到唯一的待审批请求，请核对原消息是否已处理。'))
    if (!z.object({resolved:z.literal(true),decision:z.literal(decision)}).safeParse(result).success)
      return resolved(v,error('审批结果未确认，请先核对状态。',202))
    return response(v,'已'+v.arguments+'该请求。')
  }
  return settingsCommand(ctx,bot,v)
}
function basic(ctx:QqContext,bot:Bot,v:Input) {
  if (v.name==='角色') {
    const row=ctx.db.prepare('SELECT name,description FROM characters_character WHERE creator_id=? AND id=?')
      .get(ctx.user,bot.assistant_id??bot.character_id??null)
    return response(v,row?String(row.name)+'\n'+String(row.description):'尚未绑定角色')
  }
  if (v.name==='语音') {
    if (v.arguments&&!['开启','关闭'].includes(v.arguments)) return resolved(v,error('请使用 /语音 开启 或 /语音 关闭。'))
    const args=z.enum(['开启','关闭','']).parse(v.arguments)
    const enabled=args?args==='开启':z.boolean().parse(v.voice_enabled)
    return response(v,enabled?'语音已开启':'语音已关闭',args?{runtime_action:{type:'set_voice_mode',enabled}}:{})
  }
  if (v.name==='记忆') {
    const rows=ctx.db.prepare(`SELECT summary_text FROM qq_bot_group_memory_segment
      WHERE bot_id=? AND character_id=? AND group_qq_number=? ORDER BY end_time DESC LIMIT 10`)
      .all(bot.id,bot.assistant_id??bot.character_id??null,v.group_id)
    return response(v,rows.map(r=>r.summary_text).join('\n')||'当前会话没有群记忆。')
  }
}
function cancel(ctx:QqContext,bot:Bot,v:Input,channel?:Channel|null) {
  if (!v.group_id||!channel?.cancelGroupInput||!v.reply_to_id)
    return resolved(v,error('请在群内引用自己排队中的消息，发送 /取消。'))
  const stop=channel.cancelGroupInput.bind(channel)
  return async()=>{
    const result=await stop({user_id:String(ctx.user),bot_qq:bot.bot_id,contact_qq:v.user_id,group_qq:v.group_id,message_id:v.reply_to_id})
    const ack=z.object({cancelled:z.boolean()}).safeParse(result)
    if (!ack.success) return resolved(v,error('取消结果未确认，请先核对状态。',202))
    return ack.data.cancelled?response(v,'已取消这条排队消息。'):resolved(v,error('没有可取消的排队消息，请核对引用的消息。'))
  }
}
function tools(ctx:QqContext,bot:Bot,v:Input) {
  if (v.group_id) return resolved(v,error('该命令仅支持私聊。'))
  if (v.name==='QQ能力') return resolved(v,capabilityPage(v.arguments))
  if (!['QQ操作','QQ事件','QQ自动化','说说'].includes(v.name)) return resolved(v,error('未知命令，请发送 /帮助 查看可用命令。'))
  if (v.name==='说说'&&!v.arguments) return resolved(v,error('请在 /说说 后填写要发布的内容。'))
  let params
  try { params=operation(v) }
  catch { return resolved(v,error('命令参数格式错误，请发送 /帮助 '+v.name+' 查看用法。')) }
  const body={request_id:v.request_id,...params}
  const pending=outgoing({...ctx,body},bot,v.name==='说说'?'qzone/publish':'actions/execute')
  if (typeof pending!=='function') return resolved(v,pending)
  return async()=>{
    try { return resolved(v,await pending()) }
    catch { return resolved(v,error('操作结果未确认，请先核对 QQ 状态，避免重复执行。',202)) }
  }
}
export function control(ctx:QqContext,bot:Bot,channel?:Channel|null) {
  const v=schema.parse(ctx.body)
  v.name=aliases.get(v.name)??v.name
  const allowed=(capability:string)=>authorize(ctx.db,bot.id,{user_id:v.user_id,group_id:v.group_id,capability,target_qq:v.mentions[0]}).approved
  if (!allowed(capabilityFor(v.name,v.arguments))) return resolved(v,error('当前会话无权执行该命令。',403))
  if (v.name==='帮助') {
    const topic=v.arguments.replace(/^[/!！]/,'').trim()
    const profile=find(ctx.db,ctx.user,bot.id)??bot
    const page=help(aliases.get(topic)??topic,!!v.group_id,allowed,!!channel?.cancelGroupInput,!!channel)
    return async()=>response(v,page.content,await page.images(profile,ctx.mediaRoot))
  }
  const simple=basic(ctx,bot,v)
  if (simple) return simple
  if (['状态','模式','权限','审批'].includes(v.name)) return management(ctx,bot,v,channel)
  if (v.name==='取消') return cancel(ctx,bot,v,channel)
  return tools(ctx,bot,v)
}
