import { createHash,randomUUID } from 'node:crypto'
import { validate } from './validation.ts'
import { z } from 'zod'
import catalog from './action-catalog.json' with {type:'json'}
import { reply,stamp,type Result } from '../external-service/index.ts'
import { access,authorize } from './access.ts'
import { automation } from './settings.ts'
import { events } from './history.ts'
import { error,number,ok,type Bot } from './ownership.ts'
import type { QqContext } from './types.ts'

type Target={field:string;target:string;optional?:boolean}
type Spec={target:string;target_field:string|null;parameters:object;mutating:boolean;description:string;
  available?:boolean;unavailable_reason?:string;scope_targets?:Target[];conditional_target_uins?:boolean;
  resource_fields?:{message_field:string;field:string;kinds:string[]}[]}
const specs=new Map<string,Spec>(Object.entries(catalog))
export function capabilities(url:URL) {
  const name=url.searchParams.get('action')
  if (name&&!specs.has(name)) return error('未知操作')
  const actions=Object.fromEntries([...specs].filter(([k])=>!name||k===name).map(([k,v])=>[k,
    {description:v.description,mutating:v.mutating,target:v.target,available:v.available!==false,
      unavailable_reason:v.unavailable_reason,...(name?v:{})}]))
  return ok({actions,count:Object.keys(actions).length,protocol:'napcat-action.v1',requires_online_bot:true})
}
const context=z.object({session_id:z.string().min(1).max(128),bot_qq:number,contact_qq:number,group_qq:number.optional()})
const command=z.object({action:z.string().min(1).max(128),params:z.record(z.string(),z.unknown()).default({}),
  request_id:z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/).default(()=>randomUUID()),mode:z.enum(['read','write']).optional(),qq_context:context.optional()}).strict()
type Input=z.infer<typeof command>
function source(ctx:QqContext,bot:Bot,id:unknown) {
  const rows=ctx.db.prepare(`SELECT s.qq_number,s.is_group,m.metadata FROM qq_bot_chat_message m
    JOIN qq_bot_chat_session s ON s.id=m.session_id WHERE s.bot_id=? AND m.external_message_id=? LIMIT 2`)
    .all(bot.id,String(id))
  if (rows.length!==1) return
  const row=rows[0]!
  return {type:row.is_group?'group':'user',qq:String(row.qq_number),resources:JSON.parse(String(row.metadata)).resource_ids??{}}
}
function validTargets(ctx:QqContext,bot:Bot,input:Input,spec:Spec) {
  const {params,action}=input
  const group=input.qq_context?.group_qq
  const allow=(type:string,qq:string)=>(!group||type==='group'&&qq===group)&&access(ctx.db,bot.id,type,qq).approved
  const targets=[...spec.scope_targets??[]]
  const type=action==='send_flash_msg'?('group_id' in params?'group':'user'):spec.target
  if (group&&['request','account','none'].includes(type)) return false
  if (!['request','account','none'].includes(type)) targets.push({field:spec.target_field||type+'_id',target:type})
  if (spec.conditional_target_uins&&Array.isArray(params.target_uins)&&!params.target_uins.every(v=>allow('user',String(v)))) return false
  return checkTargets(ctx,bot,input,targets,allow)&&validReferences(ctx,bot,input,spec)
}
function checkTargets(ctx:QqContext,bot:Bot,{params}:Input,targets:Target[],allow:(type:string,qq:string)=>boolean) {
  for (const item of targets) {
    if (item.optional&&!(item.field in params)) continue
    const value=String(params[item.field]??'')
    if (item.target!=='message') {if (!allow(item.target,value)) return false;continue}
    const scope=source(ctx,bot,value)
    if (!scope||!allow(scope.type,scope.qq)) return false
    if (params.group_id&&scope.qq!==String(params.group_id)) return false
  }
  return true
}
function validReferences(ctx:QqContext,bot:Bot,{params,action}:Input,spec:Spec) {
  for (const r of spec.resource_fields??[]) {
    const src=source(ctx,bot,params[r.message_field])
    if (!src||action==='get_private_file_url'&&src.type!=='user') return false
    if (!r.kinds.some(k=>Array.isArray(src.resources[k])&&src.resources[k].slice(0,8).map(String).includes(String(params[r.field])))) return false
  }
  const refs:unknown[]=[]
  if (action.includes('group_todo')&&params.message_id) refs.push(params.message_id)
  for (const list of [params.message,params.messages]) {
    if (!Array.isArray(list)) continue
    for (const v of list) collect(refs,v)
  }
  return refs.every(id=>{
    const src=source(ctx,bot,id)
    return src&&src.qq===String(params[src.type+'_id'])
  })
}
function collect(refs:unknown[],v:{type?:string;data?:{id?:unknown;content?:unknown}}) {
  if (v?.type==='reply') refs.push(v.data?.id)
  if (v?.type==='node'&&Array.isArray(v.data?.content))
    for (const item of v.data.content) if (item?.type==='reply') refs.push(item.data?.id)
}
function filterHistory(bot:Bot,action:string,params:Input['params'],raw:unknown) {
  if (!['get_friend_msg_history','get_group_msg_history'].includes(action)) return raw
  const result=z.object({messages:z.array(z.unknown())}).passthrough().safeParse(raw)
  if (!result.success) return {messages:[]}
  const group=action==='get_group_msg_history'
  const target=String(group?params.group_id:params.user_id)
  const messages=result.data.messages.slice(0,100).filter(item=>{
    const parsed=z.record(z.string(),z.unknown()).safeParse(item)
    if (!parsed.success) return false
    const m=parsed.data
    if (group) return m.message_type==='group'&&String(m.group_id)===target
    const sender=String(m.user_id??z.object({user_id:z.unknown()}).safeParse(m.sender).data?.user_id)
    return m.message_type==='private'&&(sender===target||sender===bot.bot_id&&String(m.target_id??m.peer_id)===target)
  })
  return {...result.data,messages,filtered_messages:result.data.messages.length-messages.length}
}
function local(ctx:QqContext,bot:Bot,input:Input) {
  const {action,params,mode}=input
  const write=action==='__automation__'&&'rules' in params
  if (mode&&write!==(mode==='write')) return error('操作超出读写权限',403)
  const url=new URL(ctx.url)
  for (const [k,v] of Object.entries(params)) url.searchParams.set(k,String(v))
  let result:Result
  if (action==='__automation__') result=automation({...ctx,body:params,method:write?'PUT':'GET'},bot)
  else if (action==='__capabilities__') result=capabilities(url)
  else if (action==='__events__') result=events(ctx.db,bot.id,url)
  else return error('未知操作')
  if (result.status!==200) return result
  return ok({action,request_id:input.request_id,status:'success',result:(result.data as {data:unknown}).data,message:'操作成功'})
}
function deliver(ctx:QqContext,bot:Bot,{request_id,action,params}:Input) {
  return async()=>{
    const data={request_id,action,params,expected_bot_id:bot.bot_id}
    const ack=await ctx.bus.request(bot.id,'napcatActionBot',request_id,[{command:'napcatActionHost',subCommand:'execute',data}])
    const status=ack.action===action&&['success','failed'].includes(String(ack.status))?ack.status:'unknown'
    const message=status==='unknown'?'结果未确认，请先核对 QQ 状态':String(ack.message??'')
    return reply({success:status==='success',message,data:{request_id,action,status,message,
      result:status==='success'?filterHistory(bot,action,params,ack.result):null,code:String(ack.code??'')}},status==='success'?200:status==='failed'?502:202)
  }
}
function trusted(ctx:QqContext,bot:Bot,v:z.infer<typeof context>) {
  if (!ctx.service||v.bot_qq!==bot.bot_id) return false
  const group=v.group_qq
  if (!authorize(ctx.db,bot.id,{user_id:v.contact_qq,group_id:group,capability:group?'group_agent':'admin'}).approved) return false
  if (!group) return true
  const policy=ctx.db.prepare("SELECT options FROM qq_bot_automation_rule WHERE bot_id=? AND kind='group_agent' AND enabled=1 AND target_id=?").get(bot.id,group)
  return policy&&JSON.parse(String(policy.options)).allow_actions===true
}
function reserve(ctx:QqContext,bot:Bot,{action,params,request_id}:Input) {
  const group=action==='set_group_add_request'
  const digest=createHash('sha256').update((group?'group:':'friend:')+params.flag).digest('hex')
  return ctx.db.prepare(`UPDATE qq_bot_event SET handling='processing',action_request_id=?,updated_at=? WHERE bot_id=?
    AND request_key=? AND handling='pending' AND received_at>=? AND (?=0 OR json_extract(payload,'$.sub_type')=?)`)
    .run(request_id,stamp(ctx.now),bot.id,digest,stamp(ctx.now-604800000),Number(group),String(params.sub_type)).changes===1
}
export function execute(ctx:QqContext,bot:Bot) {
  const input=command.parse(ctx.body)
  const {action,params,mode,qq_context}=input
  if (qq_context&&!trusted(ctx,bot,qq_context)) return error('会话无权执行',403)
  if (action.startsWith('__')&&!qq_context?.group_qq) return local(ctx,bot,input)
  const spec=specs.get(action)
  if (!spec||spec.available===false||!validate(spec,action,params)) return error('操作或参数无效')
  if (mode&&spec.mutating!==(mode==='write')) return error('操作超出读写权限',403)
  if (!validTargets(ctx,bot,input,spec)) return error('目标未获准',403)
  if (!ctx.bus.online(bot.id)||bot.status!=='online') return error('机器人离线',409)
  if (spec.target==='request') {
    if (!reserve(ctx,bot,input)) return error('请求不存在或已处理',409)
  }
  return deliver(ctx,bot,input)
}
