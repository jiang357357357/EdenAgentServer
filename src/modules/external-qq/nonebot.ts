import { z } from 'zod'
import { reply } from '../external-service/index.ts'
import { authorize } from './access.ts'
import { append } from './history.ts'
import { base,botNumber,error,missing,number,ok,wrong,type Bot } from './ownership.ts'
import type { QqContext } from './types.ts'
export function nonebot(ctx:QqContext,action:string) {
  if (action.endsWith('reply')) return ctx.method==='POST'?reply({success:false,reply:null,message:'暂不支持自动回复'},501):wrong()
  const info=action.endsWith('info')
  if (ctx.method!==(info?'GET':'POST')) return wrong()
  const id=botNumber.parse(ctx.url.searchParams.get('bot_id')??z.object({bot_id:z.coerce.string()}).parse(ctx.body).bot_id)
  const bot=ctx.db.prepare(base+' AND b.bot_id=?').get(ctx.user,id) as Bot|undefined
  if (!bot) return missing()
  if (info) return reply({success:true,role_info:bot.assistant_name||bot.character_name||'当前 QQBot 暂无可用角色'})
  const qq=z.coerce.string().pipe(number)
  const v=z.object({user_id:qq,group_id:qq.optional(),message_type:z.enum(['group','private']),
    message_id:z.coerce.string().min(1).max(128),plain_text:z.string().max(32000)}).parse(ctx.body)
  const group=v.message_type==='group'
  const target=group?number.parse(v.group_id):v.user_id
  if (!authorize(ctx.db,bot.id,{user_id:v.user_id,group_id:group?target:''}).approved) return error('会话未获准',403)
  const message_id=append(ctx.db,bot.id,target,group,'user',v.plain_text,{onebot_message_id:v.message_id,sender_user_id:v.user_id},v.message_id)
  return ok({message_id})
}
