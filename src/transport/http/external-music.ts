import { randomUUID } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import type { IncomingMessage,ServerResponse } from 'node:http'
import { get } from 'node:https'
import { BlockList } from 'node:net'
import { pipeline } from 'node:stream/promises'
import { z } from 'zod'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { OsTools } from '../../modules/os/index.ts'
import { failure,positive,reply } from '../../modules/external-service/index.ts'

export const interaction=/^\/api\/interaction\/(music\/(?:search|platforms)|session\/init)\/$/
export const proxyPath='/api/external/music/proxy/'
export async function interact(store:IdentityStore,url:URL,req:IncomingMessage,music?:Pick<OsTools,'call'>) {
  if (req.method!=='GET') return failure(405,'请求方法不允许。')
  const action=interaction.exec(url.pathname)![1]
  if (action==='session/init') {
    if (!req.headers.authorization) return reply({session_id:randomUUID(),is_bound:false})
    const token=/^Token ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(req.headers.authorization)?.[1]
    const result=token&&store.authenticated(token,(db,user)=>{
      const id=db.prepare('SELECT ws_session_id FROM users_user WHERE id=?').get(user)?.ws_session_id||randomUUID()
      db.prepare('UPDATE users_user SET ws_session_id=? WHERE id=?').run(id,user)
      return reply({session_id:id,is_bound:true})
    })
    return result||failure(401,'登录已失效。')
  }
  if (!music) return failure(503,'本地音乐服务尚未启动。')
  if (action==='music/platforms') return reply(await music.call('list_music_platforms',{}))
  const query=z.string().trim().min(1).max(512).parse(url.searchParams.get('query'))
  const page=positive.parse(url.searchParams.get('page')??1),platform=url.searchParams.get('platform')??'all'
  const result=await music.call('search_music',{query,page,platform})
  if (!Array.isArray(result.data)) return failure(502,'音乐搜索失败。')
  const more=result.data.length>=10
  return reply({items:result.data,has_more:more,next_cursor:more?String(page+1):null})
}

const blocked=new BlockList()
for (const [ip,prefix] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],
  ['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],
  ['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',3]] as const) blocked.addSubnet(ip,prefix)
const domains=['jbsou.cn','music.126.net','music.163.com','qq.com','qpic.cn','kuwo.cn','kugou.com','kgimg.com',
  'migu.cn','baidu.com','bdstatic.com','y.qq.com']
async function upstream(url:URL,range:string|undefined,signal:AbortSignal,redirects=3):Promise<IncomingMessage> {
  if (!['https:','http:'].includes(url.protocol)||url.username||url.password||url.port||
      !domains.some(d=>url.hostname===d||url.hostname.endsWith('.'+d))) throw new Error('音乐地址不受支持')
  url.protocol='https:'
  const {address}=await lookup(url.hostname,{family:4})
  if (blocked.check(address)) throw new Error('音乐地址不可用')
  const response=await new Promise<IncomingMessage>((resolve,reject)=>{
    get(url,{signal,agent:false,family:4,headers:range?{Range:range}:{},
      lookup:(_host,_opts,callback)=>callback(null,address,4)},resolve).once('error',reject)
  })
  if (response.statusCode&&[301,302,303,307,308].includes(response.statusCode)&&response.headers.location&&redirects>0) {
    response.destroy()
    return upstream(new URL(response.headers.location,url),range,signal,redirects-1)
  }
  return response
}
export async function media(req:IncomingMessage,res:ServerResponse,url:URL) {
  const raw=url.searchParams.get('url')
  const range=req.headers.range
  if (req.method!=='GET'||!raw||!URL.canParse(raw)||(range&&!/^bytes=\d*-\d*$/.test(range))) {
    res.writeHead(400).end();return true
  }
  const abort=new AbortController()
  res.once('close',()=>abort.abort())
  try {
    const response=await upstream(new URL(raw),range,AbortSignal.any([abort.signal,AbortSignal.timeout(120000)]))
    const type=response.headers['content-type']?.split(';')[0]??'audio/mpeg'
    if (![200,206].includes(response.statusCode!)||! /^(audio\/[\w.+-]+|image\/(jpeg|png|webp|gif)|text\/plain|application\/octet-stream)$/i.test(type)) {
      response.destroy()
      res.writeHead(502).end();return true
    }
    for (const header of ['content-length','content-range','accept-ranges']) {
      const value=response.headers[header]
      if (value) res.setHeader(header,value)
    }
    res.writeHead(response.statusCode!,{'Content-Type':type,'X-Content-Type-Options':'nosniff','Cache-Control':'no-cache'})
    await pipeline(response,res)
  } catch {
    if (res.headersSent) res.destroy()
    else res.writeHead(502).end()
  }
  return true
}
