import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { BodyError, readBlobBody } from './blob-body.ts'
import { mobileHandlers } from './mobile-handlers.ts'
import { mobileVoiceSchema } from './mobile-call.ts'
import { mobileControlsSchema } from './mobile-controls.ts'
import { readConversation, requestSchema, type MobileRuntime } from './mobile-sessions.ts'
import { streamMobileReply } from './mobile-stream.ts'

const session = z.string().min(1).max(128)
const uuid = z.string().uuid()
const get = z.union([
  z.object({ agent_reply:session, event_id:uuid }).strict(),
  z.object({ agent_stream:session, input_id:uuid, after:z.string().default('0') }).strict(),
  z.object({ agent_asset:session, event_id:uuid, asset_id:z.string(), call_id:uuid.optional(), offset:z.string().optional() }).strict(),
])
const post = z.union([
  z.object({ agent_session:session }).strict(),
  z.object({ agent_delete:session, event_id:uuid }).strict(),
  z.object({ agent_voice:session }).strict(),
  z.object({ agent_control:z.literal('1'), session:session.optional() }).strict(),
])
const draft = requestSchema.shape.send.unwrap().extend({
  text:z.string().max(32000).default(''),
  image:requestSchema.shape.send.unwrap().shape.image.nullish(),
})

async function json(req:IncomingMessage, limit:number) {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    throw new BodyError(400,'请求格式无效')
  return JSON.parse((await readBlobBody(req,limit,10000)).toString('utf8')) as unknown
}

export function parseOperation(method:string, query:Record<string,string>) {
  if (method === 'GET') return get.parse(query)
  if (method === 'POST') return post.parse(query)
  throw new BodyError(405,'请求方式无效')
}

type Access = {
  runtimes: AccountRuntimes
  runtime: MobileRuntime
  userId: string
  pairingId: string
  paired: () => boolean
}

async function send(req:IncomingMessage, access:Access, id:string) {
  const value = draft.parse(await json(req,6*1024*1024))
  const input = requestSchema.parse({user_id:access.userId,send:{...value,image:value.image ?? undefined}})
  if (!access.paired()) throw new BodyError(401,'手机配对已失效')
  return readConversation(access.runtime,id,input)
}

async function control(req:IncomingMessage, access:Access, id:string|undefined) {
  const input = mobileControlsSchema.parse(await json(req,1600))
  const {runtimes, runtime, userId} = access
  const handler = mobileHandlers(runtimes).controls
  if (!handler) throw new BodyError(503,'桌面会话设置不可用')
  if (!access.paired()) throw new BodyError(401,'手机配对已失效')
  return handler.handle(runtime,userId,id,input)
}

async function voice(req:IncomingMessage, access:Access, id:string) {
  const body = z.record(z.string(),z.unknown()).parse(await json(req,256*1024))
  if ('pairing_id' in body || body.action === 'stream_clip') throw new BodyError(400,'通话参数无效')
  const input = mobileVoiceSchema.parse({...body,pairing_id:access.pairingId})
  if (!access.paired()) throw new BodyError(401,'手机配对已失效')
  return mobileHandlers(access.runtimes).voice.handle(access.runtime,access.userId,id,input)
}

export class MobileAsset {
  constructor(readonly bytes:Buffer, readonly mime:string) {}
}

type AssetQuery = Extract<z.infer<typeof get>,{agent_asset:string}>
async function asset(query:AssetQuery, access:Access) {
  if (query.call_id) {
    if (query.offset !== undefined) throw new BodyError(416,'通话音频不支持分段读取')
    const result = await mobileHandlers(access.runtimes).voice.handle(access.runtime,access.userId,query.agent_asset,{
      action:'stream_clip', pairing_id:access.pairingId, call_id:query.call_id,
      input_id:query.event_id, asset_id:uuid.parse(query.asset_id),
    })
    return binary(result)
  }
  const offset = query.offset
  if (offset !== undefined && (!/^(0|[1-9][0-9]{0,8})$/.test(offset) || Number(offset)>100_000_000))
    throw new BodyError(416,'附件偏移无效')
  const input = requestSchema.parse({ user_id:access.userId, asset:{
    id:query.asset_id, event_id:query.event_id, offset:offset === undefined ? undefined : Number(offset),
  } })
  const result = await readConversation(access.runtime,query.agent_asset,input)
  return binary(result)
}

function binary(result:unknown) {
  if (Buffer.isBuffer(result)) return new MobileAsset(result,'application/octet-stream')
  if (!result || typeof result !== 'object' || !('data' in result) || !('mime' in result) || typeof result.data !== 'string'
    || typeof result.mime !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(result.mime)) return null
  return new MobileAsset(Buffer.from(result.data,'base64'), result.mime)
}

export async function operate(req: IncomingMessage, res: ServerResponse, query:ReturnType<typeof parseOperation>, access:Access) {
  const {runtime, userId, paired} = access
  if (!paired()) throw new BodyError(401,'手机配对已失效')
  if ('agent_stream' in query) {
    const cursor = requestSchema.shape.stream.unwrap().parse({input_id:query.input_id,after:query.after})
    return streamMobileReply(res,runtime,query.agent_stream,cursor,paired)
  }
  if ('agent_asset' in query) return asset(query,access)
  if ('agent_voice' in query) return voice(req,access,query.agent_voice)
  if ('agent_control' in query) return control(req,access,query.session)
  if ('agent_session' in query) return send(req,access,query.agent_session)
  if ('agent_reply' in query) return readConversation(runtime,query.agent_reply,{user_id:userId,copy_reply:query.event_id})
  return readConversation(runtime,query.agent_delete,{user_id:userId,delete_reply:query.event_id})
}

export function sendAsset(res:ServerResponse, result:{bytes:Buffer;mime:string}) {
  return res.writeHead(200,{
    'Cache-Control':'private, no-store, no-transform', 'Content-Type':result.mime,
    'X-Content-Type-Options':'nosniff', 'Content-Disposition':'attachment','Content-Length':result.bytes.length,
  }).end(result.bytes)
}
