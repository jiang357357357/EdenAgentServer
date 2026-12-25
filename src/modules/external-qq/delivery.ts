import { createHash,randomUUID } from 'node:crypto'
import { QQ_FILE_MAX_BYTES } from '@eden/api'
import { z } from 'zod'
import { reply } from '../external-service/index.ts'
import type { QqContext } from './types.ts'
import { find,error,number,ok,wrong,type Bot } from './ownership.ts'
import { access } from './access.ts'
import { publicUrl } from './validation.ts'
import { execute } from './actions.ts'
export { capabilities } from './actions.ts'

const request_id=z.string().regex(/^[a-zA-Z0-9_.:-]{1,128}$/)
const target=z.object({request_id:request_id.default(()=>randomUUID()),target_type:z.enum(['user','group']),
  target_qq_number:number,content:z.string().trim().min(1).max(10000),metadata:z.record(z.string(),z.unknown()).default({})})
const upload=z.object({request_id,target_type:z.enum(['user','friend']),target_qq_number:number,bot_qq:number.optional(),
  filename:z.string().min(1).max(255).regex(/^[^/\\:\x00-\x1f]+$/),byte_length:z.number().int().positive().max(QQ_FILE_MAX_BYTES),
  sha256:z.string().regex(/^[a-f0-9]{64}$/),content_base64:z.string().min(4)})
const publish=z.object({request_id:request_id.default(()=>randomUUID()),content:z.string().trim().max(2000),
  images:z.array(z.string().url().max(2048).refine(publicUrl)).max(9).default([]),
  ugc_right:z.union([z.literal(1),z.literal(4),z.literal(64)]).default(4)}).refine(v=>v.content||v.images.length)
function unknown(request_id:string) {
  return reply({success:false,data:{status:'unknown',request_id},message:'未收到匹配回执，请核对 QQ 后再决定是否重发'},202)
}
function friend(ctx:QqContext,bot:Bot,qq:string) {
  const items=JSON.parse(String(bot.qq_contacts)) as Record<string,unknown>[]
  return access(ctx.db,bot.id,'user',qq).approved&&items.some(v=>v&&String(v.user_id??v.qq_number??v.id??v)===qq)
}
function sendFile(ctx:QqContext,bot:Bot) {
  const {request_id:id,target_qq_number:qq,filename,byte_length,sha256,content_base64,target_type,bot_qq}=upload.parse(ctx.body)
  const contact=target_type==='friend'
  const valid=contact?bot.bot_id===bot_qq&&friend(ctx,bot,qq):access(ctx.db,bot.id,'user',qq).permission_level==='super_admin'
  if (!valid) return error('文件接收人未获准',403)
  if (filename==='.'||filename==='..') return error('文件名无效')
  const validate=()=>ctx.commit?.((db,user)=>{
    const current=find(db,user,bot.id)
    if (!current||current.status!=='online'||current.bot_id!==bot.bot_id) return error('设备变更')
    const allowed=contact?friend({...ctx,db},current,qq):access(db,bot.id,'user',qq).permission_level==='super_admin'
    return allowed?ok({}):error('授权已撤销')
  }).status===200
  return async()=>{
    const bytes=Buffer.from(content_base64,'base64')
    if (bytes.length!==byte_length||bytes.toString('base64')!==content_base64||createHash('sha256').update(bytes).digest('hex')!==sha256)
      return error('文件长度或摘要不匹配')
    const fields={request_id:id,target_type:'user',target_qq_number:qq}
    const frame=(file_phase:string,extra={})=>({command:'sendMessageHost',subCommand:'file',data:{...fields,file_phase,...extra}})
    const frames=[frame('start',{filename,size:byte_length,sha256})]
    for (let i=0;i<content_base64.length;i+=131072) frames.push(frame('chunk',{content_base64:content_base64.slice(i,i+131072)}))
    frames.push(frame('finish'))
    const ack=await ctx.bus.request(bot.id,'sendMessageBot',id,frames,validate)
    if (ack.status!=='sent'||ack.target_type!=='user'||String(ack.target_qq_number)!==qq||ack.api!=='upload_private_file') return unknown(id)
    return ok({...fields,status:'sent',confirmed:true,filename,byte_length,sha256,file_id:String(ack.file_id??''),...(contact?{bot_qq}:{})})
  }
}
function send(ctx:QqContext,bot:Bot) {
  const data=target.parse(ctx.body)
  if (!access(ctx.db,bot.id,data.target_type,data.target_qq_number).approved) return error('发送目标未获准',403)
  return async()=>{
    const ack=await ctx.bus.request(bot.id,'sendMessageBot',data.request_id,[{command:'sendMessageHost',subCommand:'send',data}])
    return ack.status==='sent'&&ack.target_type===data.target_type&&String(ack.target_qq_number)===data.target_qq_number
      ?ok({...ack,confirmed:true}):unknown(data.request_id)
  }
}
function qzone(ctx:QqContext,bot:Bot) {
  const data={...publish.parse(ctx.body),expected_bot_id:bot.bot_id}
  return async()=>{
    const ack=await ctx.bus.request(bot.id,'qzonePublishBot',data.request_id,[{command:'qzonePublishHost',subCommand:'publish',data}])
    return ack.status==='published'?ok(ack):unknown(data.request_id)
  }
}
export function outgoing(ctx:QqContext,bot:Bot,action:string) {
  if (action==='file-friend') {
    if (ctx.method!=='GET') return wrong()
    const qq=number.parse(ctx.url.searchParams.get('recipient'))
    if (!friend(ctx,bot,qq)) return error('好友未获准',403)
    if (bot.status!=='online'||!ctx.bus.online(bot.id)) return error('机器人离线',409)
    return ok({bot_id:String(bot.id),bot_qq:bot.bot_id,target_qq_number:qq})
  }
  if (ctx.method!=='POST') return wrong()
  if (action==='actions/execute') return execute(ctx,bot)
  if (bot.status!=='online'||!ctx.bus.online(bot.id)) return error('机器人离线',409)
  if (action==='send-file') return sendFile(ctx,bot)
  return action==='send-message'?send(ctx,bot):qzone(ctx,bot)
}
