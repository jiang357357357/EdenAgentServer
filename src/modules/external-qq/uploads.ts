import { createHash } from 'node:crypto'
import { QQ_FILE_MAX_ATTACHMENTS,QQ_FILE_MAX_BYTES,QQ_FILE_TRANSFER_TIMEOUT_MS } from '@eden/api'
import { z } from 'zod'
import { number } from './ownership.ts'

const id=z.string().regex(/^[a-f0-9]{32}$/)
const start=z.object({request_id:z.string().min(1).max(128),qq_number:z.coerce.string().pipe(number),message_id:z.coerce.string().min(1).max(128),
  filename:z.string().min(1).max(255).regex(/^[^/\\\x00\r\n]+$/),size:z.number().int().min(0).max(QQ_FILE_MAX_BYTES),
  sha256:z.string().regex(/^[a-f0-9]{64}$/),is_group:z.boolean().default(false),sender_user_id:z.coerce.string().optional(),
  quoted_message_id:z.coerce.string().min(1).max(128).optional()}).refine(v=>!v.is_group||v.sender_user_id&&v.quoted_message_id)
type Upload={meta:z.infer<typeof start>;created:number;chunks:Buffer[];size:number;complete:boolean}
type Dict=Record<string,unknown>
export class Uploads {
  private files=new Map<string,Upload>()
  private prune() {
    for (const [key,item] of this.files) if (Date.now()-item.created>QQ_FILE_TRANSFER_TIMEOUT_MS) this.files.delete(key)
  }
  receive(data:Dict) {
    this.prune()
    const key=id.parse(data.upload_id)
    const item=this.files.get(key)
    if (data.phase==='start'&&!item&&this.files.size<QQ_FILE_MAX_ATTACHMENTS) {
      this.files.set(key,{meta:start.parse(data),created:Date.now(),chunks:[],size:0,complete:false})
      return
    }
    this.files.delete(key)
    if (!item||item.complete) throw Error('无效上传')
    if (data.phase==='chunk') {
      const encoded=z.string().min(4).max(131072).parse(data.content_base64)
      const bytes=Buffer.from(encoded,'base64')
      item.size+=bytes.length
      if (item.size>item.meta.size||item.chunks.length>=2048||bytes.toString('base64')!==encoded) throw Error('分块错误')
      item.chunks.push(bytes)
    } else {
      const hash=createHash('sha256')
      for (const bytes of item.chunks) hash.update(bytes)
      if (data.phase!=='finish'||item.size!==item.meta.size||hash.digest('hex')!==item.meta.sha256) throw Error('校验失败')
      item.complete=true
    }
    this.files.set(key,item)
  }
  take(raw:unknown,request:string,qq:string,sender:string,group:boolean,message:string) {
    this.prune()
    const ids=z.array(id).max(QQ_FILE_MAX_ATTACHMENTS).parse(raw??[])
    return ids.map(key=>{
      const file=this.files.get(key)
      this.files.delete(key)
      if (!file?.complete) throw Error('未上传')
      const m=file.meta
      if (m.request_id!==request||m.qq_number!==qq||m.message_id!==message||m.is_group!==group||
        group&&m.sender_user_id!==sender) throw Error('文件归属错误')
      return {filename:m.filename,quoted:m.quoted_message_id,chunks:file.chunks}
    })
  }
}
export type Attachments=ReturnType<Uploads['take']>
const groupMetadata=z.object({
  group_file_reply:z.object({message_id:z.string().min(1),group_id:z.coerce.string()}),
  reply_to:z.object({message_id:z.coerce.string()}),mentions:z.array(z.object({qq:z.coerce.string()})),
  files:z.array(z.object({filename:z.string(),file_size:z.number().int().nonnegative(),media_kind:z.string().optional()})),
  images:z.array(z.unknown()).max(0).optional()
})
export function checkQuote(metadata:Dict,bot:string,group:string,files:Attachments) {
  const m=groupMetadata.parse(metadata)
  const source=m.group_file_reply
  if (source.group_id!==group||m.reply_to.message_id!==source.message_id||!m.mentions.some(v=>v.qq===bot)
      ||files.length!==m.files.length) throw Error('引用来源不匹配')
  for (const [index,item] of files.entries()) {
    const original=m.files[index]!
    if (item.quoted!==source.message_id) throw Error('引用消息不匹配')
    const size=item.chunks.reduce((n,b)=>n+b.length,0)
    const video=original.media_kind==='video'
    if (!video&&item.filename!==original.filename||(!video||original.file_size)&&original.file_size!==size)
      throw Error('引用内容不匹配')
  }
}
