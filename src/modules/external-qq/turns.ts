import type { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { access,authorize } from './access.ts'
import { append,conversation } from './history.ts'
import { number,type Bot } from './ownership.ts'
import { checkQuote,type Attachments,type Uploads } from './uploads.ts'
import type { Notify } from './progress.ts'
import { render } from './cards.ts'

export interface Channel {
  availability?(raw:unknown):Promise<unknown>
  cancelGroupInput?(raw:unknown):Promise<unknown>
  file?(raw:unknown):Promise<unknown>
  submit(raw:unknown):Promise<unknown>
  status(raw:unknown):unknown
  permissionMode(raw:unknown):unknown
  resolvePermission(raw:unknown):unknown
  upload(raw:unknown):Promise<unknown>
  stage(raw:unknown):Promise<unknown>
}
export type NormalReply=(scope:{user:number;bot:string;contact:string;group:string;character:number;message:string;text:string;voice:boolean})=>Promise<{content:string;audio_url?:string}>
export type Bridge=(owner:number)=>Channel|null|undefined
type Dict=Record<string,unknown>
const input=z.object({qq_number:z.coerce.string().pipe(number),is_group:z.boolean().default(false),
  content:z.string().max(32000).default(''),metadata:z.record(z.string(),z.unknown()).default({}),
  request_id:z.string().min(1).max(128).optional(),store_request_id:z.string().min(1).max(128).optional()})
const result=(command:string,data:Dict,subCommand='success')=>({command,subCommand,data})
export function allowed(db:DatabaseSync,bot:Bot,data:Dict) {
  const v=input.parse(data)
  const sender=v.is_group?String(v.metadata.sender_user_id??''):v.qq_number
  const group=v.is_group?v.qq_number:''
  return authorize(db,bot.id,{user_id:sender,group_id:group}).approved
}
function shared(db:DatabaseSync,bot:Bot,group:string,sender:string,message:string,seq:number,metadata:Dict) {
  const rule=db.prepare("SELECT options FROM qq_bot_automation_rule WHERE bot_id=? AND target_id=? AND kind='group_agent' AND enabled=1")
    .get(bot.id,group)
  if (!rule||!authorize(db,bot.id,{user_id:sender,group_id:group,capability:'group_agent'}).approved) throw Error('群智能体未开启')
  const session=conversation(db,bot.id,group,true)
  const rows=db.prepare('SELECT * FROM qq_bot_chat_message WHERE session_id=? AND conversation_seq<? ORDER BY conversation_seq DESC LIMIT 50')
    .all(session.id!,seq)
  const messages=rows.reverse().map(row=>{
    const meta=JSON.parse(String(row.metadata))
    return {source_key:String(row.id),message_id:String(row.external_message_id??''),sequence:row.conversation_seq,
      role:row.role,sender_name:String(meta.sender_name??'').slice(0,128),sender_qq:String(meta.sender_user_id??''),
      sender_permission:row.sender_permission,timestamp:row.created_at,content:String(row.content).slice(0,3000)}
  })
  return {schema_version:'qq-group-turn.v6',allow_actions:false,
    context:{schema_version:'qq-group-shared.v1',bot_qq:bot.bot_id,group_qq:group,operator_qq:sender,
      speaker_name:String(metadata.sender_name??'').slice(0,128),speaker_permission:access(db,bot.id,'user',sender).permission_level,
      source_key:message,sequence:seq,previous_source_key:messages.at(-1)?.source_key??null,messages,
      reply_length:bot.agent_reply_length,prompt_mode_enabled:Boolean(bot.agent_prompt_mode_enabled)}}
}
async function run(channel:Channel,scope:Dict,request:Dict,id:string,valid:()=>boolean,notify:Notify) {
  const accepted=z.object({input_id:z.string()}).parse(await channel.submit(request))
  let after_seq='0'
  for (let n=0;n<1200&&valid();n++) {
    const state=z.object({status:z.string(),text:z.string().optional(),next_seq:z.string().optional(),updates:z.array(z.record(z.string(),z.unknown())).default([])})
      .parse(channel.status({...scope,input_id:accepted.input_id,after_seq}))
    await notify(channel,scope,accepted.input_id,state.updates)
    if (!valid()) throw Error('权限已撤销')
    if (state.status==='completed') return result('reply',{request_id:id,content:state.text??''})
    if (['failed','cancelled','canceled','rejected'].includes(state.status)) break
    after_seq=state.next_seq??after_seq
    await delay(500)
  }
  throw Error('会话中止')
}
async function attached(channel:Channel,scope:Dict,request:Dict,files:Attachments,id:string,valid:()=>boolean,notify:Notify) {
  const attachments=[]
  for (const file of files) {
    if (!valid()) throw Error('权限已撤销')
    const data=await channel.upload({...scope,filename:file.filename,mime:'application/octet-stream',
      content_base64:Buffer.concat(file.chunks).toString('base64')})
    const {blobId,mime,filename}=z.object({blobId:z.uuid(),mime:z.string(),filename:z.string()}).parse(data)
    attachments.push({blobId,mime,filename})
  }
  if (!valid()) throw Error('权限已撤销')
  if (attachments.length&&!request.text&&!scope.group_qq) {
    await channel.stage({...scope,message_id:request.message_id,attachments})
    return result('reply',{request_id:id,content:'已收到文件，请继续发送处理要求。'})
  }
  return run(channel,scope,{...request,attachments,...(scope.group_qq&&files.length?{quoted_message_id:files[0]!.quoted}:{})},id,valid,notify)
}
export function agentMode(db:DatabaseSync,bot:Bot,data:Dict) {
  const v=input.parse(data)
  if (v.is_group) return (v.metadata.to_me===true||v.metadata.group_agent_trigger===true)&&authorize(db,bot.id,{user_id:v.metadata.sender_user_id,group_id:v.qq_number,capability:'group_agent'}).approved
  const session=db.prepare('SELECT reply_mode FROM qq_bot_chat_session WHERE bot_id=? AND qq_number=? AND is_group=0').get(bot.id,v.qq_number)
  return session?.reply_mode==='agent'&&authorize(db,bot.id,{user_id:v.qq_number,capability:'super_admin'}).approved
}
function normalReply(bot:Bot,v:z.infer<typeof input>,voice:boolean,normal:NormalReply|undefined,valid:()=>boolean) {
  if (!normal||!bot.character_id||!v.request_id) throw Error('普通对话未接入')
  return async()=>{
    const reply=await normal({user:bot.owner_id,bot:bot.bot_id,contact:v.is_group?String(v.metadata.sender_user_id):v.qq_number,
      group:v.is_group?v.qq_number:'',character:Number(bot.character_id),message:messageId(v),text:v.content,voice})
    if (!valid()) throw Error('权限已撤销')
    return result('reply',{request_id:v.request_id,...reply})
  }
}
export function turn(db:DatabaseSync,bot:Bot,command:string,data:Dict,bridge:Bridge|undefined,valid:()=>boolean,uploads:Uploads,notify:Notify,normal?:NormalReply,root?:string) {
  if (command==='renderCard') return async()=>result(command,{request_id:data.request_id,
    images_base64:await render(bot,z.string().max(16000).parse(data.content),root)})
  const v=input.parse(data)
  if (!allowed(db,bot,data)) throw Error('会话未获准')
  const sender=v.is_group?String(v.metadata.sender_user_id):v.qq_number
  const scope={user_id:String(bot.owner_id),bot_qq:bot.bot_id,contact_qq:sender,...(v.is_group?{group_qq:v.qq_number}:{})}
  const external=messageId(v)
  if (command==='store'&&v.store_request_id) {
    append(db,bot.id,v.qq_number,v.is_group,'user',v.content,v.metadata,external)
    return result(command,{store_request_id:v.store_request_id})
  }
  if (command==='chat'&&!agentMode(db,bot,data)) return normalReply(bot,v,data.need_voice===true,normal,valid)
  const channel=bridge?.(bot.owner_id)
  if (!channel||!v.request_id) throw Error('智能体未接入')
  const character=bot.assistant_id??bot.character_id
  if (command!=='chat'||!character) throw Error('缺少角色')
  const message=append(db,bot.id,v.qq_number,v.is_group,'user',v.content,v.metadata,external)
  const seq=db.prepare('SELECT conversation_seq FROM qq_bot_chat_message WHERE id=?').get(message!)!.conversation_seq
  const options=v.is_group?shared(db,bot,v.qq_number,sender,String(message),Number(seq),v.metadata)
    :{schema_version:'qq-turn.v4',reply_length:bot.agent_reply_length,prompt_mode_enabled:Boolean(bot.agent_prompt_mode_enabled)}
  const request={...scope,...options,message_id:external,text:v.content,character_id:character}
  const files=uploads.take(v.metadata.file_upload_ids,v.request_id,v.qq_number,sender,v.is_group,external)
  return async()=>{
    if (files.length&&v.is_group) checkQuote(v.metadata,bot.bot_id,v.qq_number,files)
    const output=await attached(channel,scope,request,files,v.request_id!,valid,notify)
    if (bot.agent_reply_card_enabled&&output.data.content) {
      const images=await render(bot,String(output.data.content),root).catch(()=>[])
      if (!valid()) throw Error('权限已撤销')
      if (images.length) output.data.images_base64=images
    }
    return output
  }
}
function messageId(v:z.infer<typeof input>) {
  return String(v.metadata.onebot_message_id??v.metadata.message_id??v.store_request_id??v.request_id??'')
}

