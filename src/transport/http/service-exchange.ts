import { timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { serviceSignature, type MonServiceIdentity } from '@eden/integrations'
import { agentPolicy, IdentitySession, type IdentityStore } from '../../modules/accounts/index.ts'
import { readBlobBody } from './blob-body.ts'

export const exchangePath = '/api/internal/service-token/'
const scope = 'core:service_token'
const policies = new Map([
  ['monagent',agentPolicy],
  ['monos',{client_id:'monos-core-service',client_type:'monos_service',scope:'scheduled_tasks:user_context'}],
])

export class ServiceExchange {
  private readonly seen = new Map<string,number>()
  constructor(private readonly store:IdentityStore,private readonly identity?:MonServiceIdentity) {}

  private authorize(req:IncomingMessage, body:Buffer, secret:string, service:string) {
    const header = (key:string)=>String(req.headers['x-mon-service-'+key] ?? '')
    const timestamp = header('timestamp'), nonce = header('nonce'), signature = header('signature')
    if (header('scope')!==scope || !/^\d{1,12}$/.test(timestamp) || !/^[\da-f-]{32,36}$/.test(nonce)
      || !/^[a-f0-9]{64}$/.test(signature) || req.headers['x-mon-subject-user-id']) return false
    const expected = serviceSignature(secret,service,scope,timestamp,nonce,exchangePath,body)
    const now = Math.floor(Date.now()/1000)
    if (Math.abs(now-Number(timestamp))>60 || !timingSafeEqual(Buffer.from(expected),Buffer.from(signature))) return false
    for (const [key,expires] of this.seen) if (expires<now) this.seen.delete(key)
    if (this.seen.has(nonce) || this.seen.size>=8192) return false
    this.seen.set(nonce,Number(timestamp)+60)
    return true
  }

  async handle(req:IncomingMessage,res:ServerResponse) {
    const reply = (status:number,data:unknown)=>res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify(data))
    if (req.method!=='POST' || req.headers.origin) return reply(405,{error:'Method not allowed'})
    const service = String(req.headers['x-mon-service-id'] ?? '')
    const policy = policies.get(service)
    const body = await readBlobBody(req,4096,5000)
    if (!policy || !this.identity?.secret || !this.authorize(req,body,this.identity.secret,service))
      return reply(401,{code:'invalid_service_identity',error:'服务身份无效'})
    const payload = JSON.parse(body.toString('utf8'))
    if (payload?.audience!==service || payload?.requested_scope!==policy.scope)
      return reply(403,{code:'invalid_service_scope',error:'服务 audience 或请求 scope 不允许'})
    const session = new IdentitySession(this.store)
    const result = session.serviceLease(this.identity.userId,policy.client_id,policy.client_type)
    if (!result) return reply(503,{code:'service_user_unconfigured',error:'未配置可供服务使用的用户上下文'})
    return reply(200,{...result,service,scope:[policy.scope],token_type:'Token'})
  }
}
