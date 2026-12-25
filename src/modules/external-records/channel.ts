import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'
import { failure, positive, present, reply, stamp, type RequestContext } from '../external-service/index.ts'

export const channelPath=/^\/api\/messages\/channel\/(user|character|event)\/$/
const channel={
  user:['channel_user_messages','ChannelUserMessage','user'],
  character:['channel_character_messages','ChannelCharacterMessage','assistant'],
  event:['channel_system_events','ChannelSystemEvent','system']
} as const
type Kind=keyof typeof channel
const field=(n=128)=>z.string().trim().max(n).default('')
const shared={conversation_link:positive,external_message_id:field(),content:z.string().trim().default(''),
  message_type:z.enum(['text','image','audio','video','file']).default('text'),
  payload:z.unknown().refine(v=>v!==null).optional()}
const schemas={
  user:z.object({...shared,sender_name:field(),sender_platform_id:z.string().trim().min(1).max(128)}),
  character:z.object({...shared,character_sender:positive.nullish(),send_status:z.enum(['pending','sent','failed']).default('pending'),
    error_message:z.string().trim().default('')}),
  event:z.object({conversation_link:positive.nullish(),external_app:positive.nullish(),processed:z.boolean().default(false),
    external_event_id:field(),event_type:z.string().trim().min(1).max(64),event_action:field(64),payload:shared.payload})
}
type Row=Record<string,SQLOutputValue>
function encode(row:Row) {
  const data=present(row,['payload'])
  data.uuid=String(row.uuid).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')
  for (const key of ['conversation_link','owner_user','external_app','character_sender']) {
    if (key+'_id' in data) {data[key]=data[key+'_id'];delete data[key+'_id']}
  }
  if ('processed' in data) data.processed=Boolean(row.processed)
  return data
}
function list({db,user,url}:RequestContext,kind:Kind) {
  const limit=z.coerce.number().int().parse(url.searchParams.get('limit')??50)
  const value=url.searchParams.get('conversation_link_id')
  const link=kind==='event'&&value===null?null:positive.parse(value)
  const order=kind==='event'?'received_at':'created_at'
  const rows=db.prepare(`SELECT * FROM ${channel[kind][0]} WHERE owner_user_id=? AND
    (? IS NULL OR conversation_link_id=?) AND (conversation_link_id IS NULL OR conversation_link_id IN
    (SELECT id FROM channel_conversation_link WHERE owner_user_id=?)) ORDER BY ${order} DESC,id DESC LIMIT ?`)
    .all(user,link,link,user,Math.min(100,Math.max(1,limit)))
  return reply(rows.map(encode))
}

function project(ctx:RequestContext,kind:Kind,session:number,row:Row) {
  const {db,now}=ctx
  const [,label,role]=channel[kind]
  const time=stamp(now)
  const payload:Record<string,unknown>={role,content:row.content??'',createdAt:new Date(now).toISOString(),
    origin:label+'.'+label+'Model'}
  for (const key of ['sender_name','sender_platform_id','message_type','event_type','event_action'])
    if (row[key]!=null) payload[key]=row[key]
  const speaker=row.character_sender_id??null
  db.prepare(`INSERT INTO Agent_message_map(external_message_id,external_parent_message_id,kind,message_payload,
    moncore_message_uuid,tool_call_id,sync_status,created_at,updated_at,session_map_id,orchestration_payload,
    speaker_character_id,speaker_assistant_id) VALUES(?,'',?,?,?,'','synced',?,?,?,'{}',?,?)`)
    .run(String(encode(row).uuid),role==='system'?'step':role,JSON.stringify(payload),row.uuid!,time,time,session,speaker,speaker)
  db.prepare(`UPDATE Agent_session_map SET last_message_at=?,updated_at=? WHERE id=?
    AND (last_message_at IS NULL OR last_message_at<?)`).run(time,time,session,time)
}

function create(ctx:RequestContext,kind:Kind) {
  const {db,user,now}=ctx
  const input=schemas[kind].parse(ctx.body)
  const link=input.conversation_link??null
  const session=db.prepare(`SELECT s.id FROM channel_conversation_link l JOIN Agent_session_map s ON s.id=l.agent_session_id
    WHERE l.id=? AND l.owner_user_id=? AND s.user_id=? AND s.source='channel' AND s.external_session_id='channel-'||l.id`)
    .get(link,user,user)
  if (link&&!session) return failure(403,'无权写入渠道会话。')
  const invalid=validateLink(ctx,input)
  if (invalid) return invalid
  const values:Record<string,string|number|null>={owner_user_id:user,uuid:randomUUID().replaceAll('-',''),
    conversation_link_id:link,payload:JSON.stringify(input.payload??{}),[kind==='event'?'received_at':'created_at']:stamp(now)}
  return insert(ctx,kind,values,input,session?.id)
}
function validateLink({db,user}:RequestContext,input:z.infer<typeof schemas[Kind]>) {
  if ('character_sender' in input && input.character_sender &&
    !db.prepare('SELECT 1 FROM characters_character WHERE creator_id=? AND id=?').get(user,input.character_sender))
    return failure(403,'角色不可用。')
  if ('external_app' in input && input.external_app &&
    !db.prepare('SELECT 1 FROM channel_external_app WHERE owner_user_id=? AND id=?').get(user,input.external_app))
    return failure(403,'应用不可用。')
}
function insert(ctx:RequestContext,kind:Kind,values:Record<string,string|number|null>,input:object,id:unknown) {
  const {db}=ctx
  // Only validated fields, never raw request keys.
  for (const [key,v] of Object.entries(input)) {
    if (key==='conversation_link'||key==='payload') continue
    const column=['external_app','character_sender'].includes(key)?key+'_id':key
    values[column]=typeof v==='boolean'?Number(v):v as string|number|null
  }
  const table=channel[kind][0]
  const fields=Object.keys(values)
  const row=db.prepare(`INSERT INTO ${table} (${fields.join(',')}) VALUES(${fields.map(()=>'?').join(',')}) RETURNING *`)
    .get(...Object.values(values))!
  if (id) project(ctx,kind,Number(id),row)
  return reply(encode(row),201)
}
export function messages(ctx:RequestContext) {
  const kind=channelPath.exec(ctx.url.pathname)![1] as Kind
  const retired=['thread','thread_id','world','world_id','owner_user','owner_user_id']
  const body=z.object({}).passthrough().parse(ctx.body)
  if (retired.some(key=>ctx.url.searchParams.has(key)||key in body)) return failure(400,'归属由当前账号确定。')
  if (ctx.method==='GET') return list(ctx,kind)
  if (ctx.method==='POST') return create(ctx,kind)
  return failure(405,'请求方法不允许。')
}
