import { randomUUID } from 'node:crypto'
import { readFile,realpath,stat } from 'node:fs/promises'
import { resolve,sep } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { Bot } from './ownership.ts'
import type { QqBus,QqContext } from './types.ts'

type Tx=<T>(job:(db:DatabaseSync)=>T)=>T
type Field='nickname'|'signature'|'avatar'
const jobs=new WeakMap<QqBus,Map<number,object>>()
export function status(bus:QqBus,id:number) {return jobs.get(bus)?.get(id)??{}}
export function schedule(ctx:QqContext,bot:Bot) {
  const tx=ctx.transaction
  if (!tx||!bot.character_id||!ctx.bus.online(bot.id)) return
  const rule=policy(ctx.db,bot)
  if (!rule) return
  const fields=JSON.parse(String(rule.options)).fields as Field[]
  const bus=ctx.bus
  ctx.after(()=>{
    if (!jobs.has(bus)) jobs.set(bus,new Map())
    const record={status:'processing',character_id:bot.character_id,fields:{} as Record<string,{status:string}>}
    jobs.get(bus)!.set(bot.id,record)
    const valid=(field:Field)=>status(bus,bot.id)===record&&fields.includes(field)&&bus.online(bot.id)
      &&tx(db=>policy(db,bot)?.updated_at===rule.updated_at)
    void (async()=>{
      for (const field of new Set(fields)) {
        if (!valid(field)) break
        const op=await action(rule,field,ctx.mediaRoot)
        if (!op||!valid(field)) {record.fields[field]={status:'skipped'};continue}
        const request_id=randomUUID()
        const ack=await bus.request(bot.id,'napcatActionBot',request_id,[{command:'napcatActionHost',subCommand:'execute',
          data:{...op,request_id,expected_bot_id:bot.bot_id}}])
        record.fields[field]={status:ack.action===op.action?String(ack.status):'unknown'}
      }
      record.status=fields.every(k=>record.fields[k]?.status==='success')?'success':'partial'
    })().catch(()=>{record.status='failed'})
  })
}
function policy(db:DatabaseSync,bot:Bot) {
  return db.prepare(`SELECT r.updated_at,r.options,c.name,c.signature,c.avatar FROM qq_bot b
    JOIN characters_character c ON c.id=b.character_id AND c.creator_id=b.owner_id
    JOIN qq_bot_automation_rule r ON r.bot_id=b.id AND r.kind='profile_sync' AND r.enabled=1
    WHERE b.owner_id=? AND b.id=? AND b.character_id=? AND r.target_id=b.bot_id`)
    .get(bot.owner_id,bot.id,bot.character_id??null)
}
async function action(row:NonNullable<ReturnType<typeof policy>>,field:Field,root?:string) {
  if (field==='nickname') return {action:'set_qq_profile',params:{nickname:String(row.name).slice(0,100)}}
  if (field==='signature') return {action:'set_self_longnick',params:{longNick:String(row.signature??'').slice(0,1000)}}
  if (!root||!row.avatar||field!=='avatar') return
  const folder=await realpath(root),file=await realpath(resolve(folder,String(row.avatar)))
  if (!file.startsWith(folder+sep)||!/\.(?:webp|jpe?g|png)$/i.test(file)||(await stat(file)).size>1048576) return
  const bytes=await readFile(file)
  if (bytes.length<=1048576) return {action:'set_qq_avatar_inline',params:{image_base64:bytes.toString('base64')}}
}
