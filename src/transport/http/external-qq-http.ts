import { createHmac,createHash,timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { QQ_FILE_MAX_JSON_BYTES } from '@eden/api'
import type { MonServiceIdentity } from '@eden/integrations'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { root,qqRequest,type Bridge,type NormalReply,type QqContext,type QqBus } from '../../modules/external-qq/index.ts'
import { failure,type RequestContext } from '../../modules/external-service/index.ts'
import { readBlobBody,BodyError } from './blob-body.ts'

export type QqOptions={qqIdentity?:MonServiceIdentity;qqBridge?:Bridge;qqNormal?:NormalReply}
const denied=failure(401,'凭据无效')
function authenticate(req:IncomingMessage,raw:Buffer,identity:MonServiceIdentity,seen:Map<string,number>) {
  const header=(name:string)=>String(req.headers['x-mon-service-'+name]??'')
  const nonce=header('nonce'),time=header('timestamp'),signature=header('signature')
  const service='monagent',scope='self_awake:user_context',path=root+'actions/execute/'
  if (req.method!=='POST'||req.url!==path||req.headers.origin||header('id')!==service||header('scope')!==scope) return false
  if (!identity.secret||req.headers['x-mon-subject-user-id']!==identity.userId||!/^\d{10}$/.test(time)) return false
  if (!/^[a-f0-9-]{36}$/.test(nonce)||!/^[a-f0-9]{64}$/.test(signature)) return false
  return verify(identity,raw,nonce,time,signature,seen)
}
function verify(identity:MonServiceIdentity,raw:Buffer,nonce:string,time:string,signature:string,seen:Map<string,number>) {
  const service='monagent',scope='self_awake:user_context',path=root+'actions/execute/'
  const now=Math.floor(Date.now()/1000)
  const digest=createHash('sha256').update(raw).digest('hex')
  const expected=createHmac('sha256',identity.secret).update([service,scope,time,nonce,identity.userId,'POST',path,digest].join('\n')).digest()
  if (Math.abs(now-Number(time))>60||!timingSafeEqual(expected,Buffer.from(signature,'hex'))) return false
  for (const [key,expires] of seen) if (expires<now) seen.delete(key)
  if (seen.has(nonce)||seen.size>=8192) return false
  seen.set(nonce,Number(time)+60)
  return true
}
async function parse(raw:Buffer,type:string,image:boolean) {
  if (!raw.length) return {}
  try {
    if (image) return (await new Response(new Uint8Array(raw),{headers:{'Content-Type':type}}).formData()).get('image')
    return JSON.parse(raw.toString()) as unknown
  } catch {throw new BodyError(400,'请求体无效')}
}
function size(path:string,image:boolean) {
  if (path.endsWith('/actions/execute/')) return 14*1024*1024
  return image?3200000:path.endsWith('/send-file/')?QQ_FILE_MAX_JSON_BYTES:1048576
}
export class QqHttp {
  private readonly seen=new Map<string,number>()
  constructor(private store:IdentityStore,private options:QqOptions,private bus:QqBus) {}
  async handle(req:IncomingMessage,url:URL,token?:string) {
    const {store,options}=this
    const service=url.pathname===root+'actions/execute/'
    if (!service&&(!token||!store.authenticated(token,()=>true))) return denied
    const image=url.pathname.endsWith('/card-image/')
    const limit=size(url.pathname,image)
    const raw=await readBlobBody(req,limit,30000)
    const id=options.qqIdentity
    if (service&&(!id||!authenticate(req,raw,id,this.seen))) return denied
    const body=await parse(raw,req.headers['content-type']??'',image)
    if (url.pathname.includes('/nonebot/')&&req.headers['x-bot-id']) url.searchParams.set('bot_id',String(req.headers['x-bot-id']))
    return this.dispatch(req.method!,url,body,token,service)
  }
  async local(method:string,url:URL,body:unknown,token:string) {
    if (url.pathname===root+'actions/execute/' || url.pathname.endsWith('/card-image/')) return denied
    if (Buffer.byteLength(JSON.stringify(body??{}))>size(url.pathname,false)) return failure(413,'请求体过大')
    return this.dispatch(method,url,body,token,false)
  }
  private async dispatch(method:string,url:URL,body:unknown,token:string|undefined,service:boolean) {
    const {store,options,bus}=this
    const id=options.qqIdentity
    const effects:Array<()=>void>=[]
    const run=(db:RequestContext['db'],user:number,now:number)=>{
      const channel=options.qqBridge?.(user)
      const ctx:QqContext={db,user,transaction:store.transaction.bind(store),now,method,url,body,bus,base:store.source,service,
        after:fn=>effects.push(fn),permission:channel?.permissionMode.bind(channel),mediaRoot:store.mediaRoot,
        availability:channel?.availability?.bind(channel),
        commit:work=>store.authenticated(token!,work)??denied}
      return qqRequest(ctx)
    }
    const result=service?store.transaction(db=>run(db,Number(id!.userId),Date.now())):store.authenticated(token!,run)
    for (const effect of effects) effect()
    return typeof result==='function'?await result():result??denied
  }
}
