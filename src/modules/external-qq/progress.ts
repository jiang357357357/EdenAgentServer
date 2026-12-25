import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { IdentityStore } from '../accounts/index.ts'
import { append } from './history.ts'
type Channel={file?:(raw:unknown)=>Promise<unknown>}
import type { QqBus } from './types.ts'
import type { Bot } from './ownership.ts'

type Dict=Record<string,unknown>
type Notify=(channel:Channel,scope:Dict,input:string,updates:Dict[])=>Promise<void>
const updateText=(v:Dict)=>{
  if (v.kind==='approval') return ['请求审批',v.capability,v.resource,v.preview,'引用此消息回复 /审批 同意 或 /审批 拒绝'].filter(Boolean).join('\n')
  if (v.kind==='tool_start') return '正在执行 '+v.name
  if (v.kind==='tool_end') return '执行结束 '+v.name
  if (v.kind==='compaction') return '正在整理上下文 '+v.processed+'/'+v.total
  return ''
}
async function file(channel:Channel,bus:QqBus,id:number,scope:Dict,input_id:string,blob_id:unknown,valid:()=>boolean) {
  if (!channel.file) throw Error('未接入文件通道')
  const item=z.object({filename:z.string(),byteLength:z.number(),sha256:z.string(),content_base64:z.string()})
    .parse(await channel.file({...scope,input_id,blob_id}))
  if (!valid()) throw Error('权限已撤销')
  const request_id=randomUUID()
  const target_type=scope.group_qq?'group':'user',target_qq_number=scope.group_qq||scope.contact_qq
  const frame=(file_phase:string,extra={})=>({command:'sendMessageHost',subCommand:'file',
    data:{request_id,target_type,target_qq_number,file_phase,...extra}})
  const frames=[frame('start',{filename:item.filename,size:item.byteLength,sha256:item.sha256})]
  for (let offset=0;offset<item.content_base64.length;offset+=131072)
    frames.push(frame('chunk',{content_base64:item.content_base64.slice(offset,offset+131072)}))
  frames.push(frame('finish'))
  const ack=await bus.request(id,'sendMessageBot',request_id,frames,valid)
  if (ack.status!=='sent'||ack.target_type!==target_type||String(ack.target_qq_number)!==target_qq_number||
      ack.api!==(scope.group_qq?'upload_group_file':'upload_private_file')) throw Error('文件投递未确认')
}
export function progress(store:IdentityStore,bot:Bot,bus:QqBus,valid:()=>boolean):Notify {
  return async(channel,scope,input,updates)=>{
    for (const v of updates) {
      if (!valid()) return
      if (v.kind==='file_send') {await file(channel,bus,bot.id,scope,input,v.blob_id,valid);continue}
      const content=updateText(v)
      if (!content||v.kind!=='approval'&&!bot.agent_tool_progress_enabled) continue
      const request_id=randomUUID()
      const target_type=scope.group_qq?'group':'user',target_qq_number=String(scope.group_qq||scope.contact_qq)
      const data={request_id,target_type,target_qq_number,content,metadata:{kind:v.kind}}
      const ack=await bus.request(bot.id,'sendMessageBot',request_id,[{command:'sendMessageHost',subCommand:'send',data}])
      if (ack.status!=='sent'||ack.target_type!==target_type||String(ack.target_qq_number)!==target_qq_number||!ack.message_id||!valid()) continue
      store.transaction(db=>append(db,bot.id,target_qq_number,!!scope.group_qq,'assistant',content,
        {permission_request_id:v.kind==='approval'?v.request_id:undefined},String(ack.message_id)))
    }
  }
}
export type { Notify }
