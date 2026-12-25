import type { IncomingMessage, ServerResponse } from 'node:http'
import { IdentitySession, serviceConfigs, type IdentityStore } from '../../modules/accounts/index.ts'
import { readBlobBody } from './blob-body.ts'

const login = '/api/api-token-auth/'
export const coreUserPaths = new Set(['/__ping',login,'/api/users/health/','/api/users/configs/',
  '/api/users/configs-stats/','/api/users/account-health/'])

export async function coreUser(store:IdentityStore, credential:string, req:IncomingMessage,res:ServerResponse) {
  const reply = (status:number,data:unknown)=>res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data))
  if (req.method!==(req.url===login ? 'POST':'GET')) return reply(405,{error:'Method not allowed'})
  if (req.url==='/__ping') return res.writeHead(200,{'Content-Type':'text/plain'}).end('pong')
  if (req.url==='/api/users/health/') return reply(200,{status:'ok',service:'UserAuth'})
  if (req.url!==login) {
    const data = serviceConfigs(store,credential,req.url!)
    return data ? reply(200,data) : reply(401,{})
  }
  const raw = (await readBlobBody(req,32768,5000)).toString('utf8')
  const input = req.headers['content-type']?.startsWith('application/x-www-form-urlencoded')
    ? Object.fromEntries(new URLSearchParams(raw)) : JSON.parse(raw || '{}')
  if (!input?.username || !input.password) return reply(400,{error:'用户名和密码不能为空'})
  const result = await new IdentitySession(store).login(input,req.headers['user-agent'] ?? '')
  if (!('token' in result.data)) return reply(result.status,result.data)
  const {token,expires_at,expires_in,absolute_expires_at,absolute_expires_in} = result.data
  return reply(200,{token,expires_at,expires_in,absolute_expires_at,absolute_expires_in})
}
