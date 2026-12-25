import type { IncomingMessage, ServerResponse } from 'node:http'
import { z } from 'zod'
import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import { MobilePairings, withAccount, type IdentityStore, phoneAvatar, thumbnail } from '../../modules/accounts/index.ts'
import { mobileCharacter } from '../../modules/characters/index.ts'
import { BodyError } from './blob-body.ts'
import { MobileAsset, operate, parseOperation, sendAsset } from './mobile-operations.ts'
import { activeMobileSession, conversationPage, mobileList } from './mobile-sessions.ts'

export const directoryPath = '/api/devices/mobile/directory/'
type Pair = NonNullable<ReturnType<typeof MobilePairings.resolve>>
const params = z.object({
  view: z.enum(['profile','agent']).optional(),
  agent_session: z.string().min(1).max(128).optional(),
  before: z.string().uuid().optional(),
}).strict()

async function directory(store: IdentityStore, runtimes: AccountRuntimes | undefined, pair: Pair, query: z.infer<typeof params>) {
  const { account, pairing_id, profile } = pair
  const image = phoneAvatar(store,account.userId)
  const summary = { pairing_id, profile:{name:profile.name, avatar:image ? directoryPath+'?profile_avatar=1&v='+image.version : null} }
  if (!query.agent_session && query.view !== 'agent') return {status:200, data:summary}
  if (!runtimes) return {status:503, data:{}}
  const runtime = await runtimes.get(account)
  return withAccount(account, async () => {
    const repository = runtime.services.sessions.repository
    if (!query.agent_session) return {status:200,data:{...summary,agent_sessions:await mobileList(repository)}}
    const session = activeMobileSession(repository,query.agent_session)
    if (!session)
      return {status:404,data:{}}
    const {character_id, ...page} = conversationPage(runtime,session,query.before)
    return {status:200,data:{...page,character:mobileCharacter(store,account.userId,character_id)}}
  })
}

export async function mobileDirectoryRequest(store: IdentityStore, runtimes: AccountRuntimes | undefined,
  req: IncomingMessage, res: ServerResponse) {
  const reply = (status:number, data:unknown) => res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data))
  const header = req.headers.authorization ?? ''
  const pair = MobilePairings.resolve(store,header)
  if (!pair) return res.writeHead(401,{'WWW-Authenticate':'EdenMobile'}).end()
  const paired = () => MobilePairings.resolve(store,header)?.pairing_id === pair.pairing_id
  try {
    const search = new URLSearchParams(req.url!.slice(directoryPath.length))
    const query = Object.fromEntries(search)
    if (search.size !== Object.keys(query).length) return reply(400,{error:'重复参数'})
    if (req.method==='GET' && query.profile_avatar==='1') return await avatarRequest(store,pair,query,paired,res)
    if (req.method === 'POST' && query.probe === 'agent-send' && search.size === 1) return res.writeHead(204).end()
    const view = req.method === 'GET' && params.safeParse(query)
    if (view && view.success) {
      const result = await directory(store,runtimes,pair,view.data)
      return paired() ? reply(result.status,result.data) : reply(401,{})
    }
    return await operation(runtimes,pair,paired,req,res,query,reply)
  } catch (error) {
    if (res.headersSent) return res.end()
    const {status,message} = mobileError(error)
    return reply(status,{error:message})
  }
}

async function avatarRequest(store:IdentityStore,pair:Pair,query:Record<string,string>,paired:()=>boolean,res:ServerResponse) {
  if (Object.keys(query).some(key=>key!=='profile_avatar' && key!=='v')) return res.writeHead(400).end()
  const bytes = await thumbnail(store,pair.account.userId,query.v).catch(()=>undefined)
  if (!paired()) return res.writeHead(401).end()
  if (!bytes) return res.writeHead(404).end()
  return res.writeHead(200,{'content-type':'image/webp','cache-control':'private, no-store','x-content-type-options':'nosniff'}).end(bytes)
}

async function operation(runtimes:AccountRuntimes|undefined, pair:Pair, paired:()=>boolean,
  req:IncomingMessage, res:ServerResponse, query:Record<string,string>, reply:(status:number,data:unknown)=>ServerResponse) {
  const action = parseOperation(req.method!,query)
  if (!runtimes) return reply(503,{})
  const runtime = await runtimes.get(pair.account)
  const result = await withAccount(pair.account,()=>operate(req,res,action,{runtimes,runtime,userId:pair.account.userId,pairingId:pair.pairing_id,paired}))
  if (res.headersSent || res.destroyed) return
  if (!paired()) return reply(401,{})
  if (result == null) return reply(404,{error:'会话或消息不存在'})
  if (result instanceof MobileAsset) return sendAsset(res,result)
  return reply(200,result)
}

function mobileError(error:unknown) {
  if (error instanceof BodyError) return error
  if (error instanceof z.ZodError || error instanceof SyntaxError) return {status:400,message:'请求参数无效'}
  if (error instanceof Error && ['Session not found','Message cursor not found in session','会话不存在或不属于当前账号'].includes(error.message))
    return {status:404,message:'桌面会话或消息位置不存在'}
  return {status:503,message:'桌面会话暂时不可用'}
}
