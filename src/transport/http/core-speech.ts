import type { IncomingMessage, ServerResponse } from 'node:http'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { cachedSpeech, readSpeechAsset, saveSpeech, synthesisInput, synthesisProfile } from '../../modules/mon/index.ts'
import { synthesizeGsv, synthesizeSystem } from '../../modules/voice/index.ts'
import { readBlobBody } from './blob-body.ts'

const endpoint='/api/tts/configs/synthesize/'
const pending=new WeakMap<IdentityStore,Set<string>>()
export function speechRoute(url:string) {
  return url===endpoint || url.startsWith('/media/tts/cache/')
}

function fail(res:ServerResponse,status:number,error_message:string) {
  return res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify({success:false,error_message}))
}

async function asset(store:IdentityStore,token:string,req:IncomingMessage,res:ServerResponse) {
  if (req.method!=='GET' && req.method!=='HEAD') return res.writeHead(405).end()
  const audio=await readSpeechAsset(store,token,req.url!.slice(7)).catch(()=>undefined)
  if (!audio) return res.writeHead(404).end()
  return res.writeHead(200,{'Content-Type':audio.mime,'Content-Length':audio.bytes.length,'X-Content-Type-Options':'nosniff'})
    .end(req.method==='HEAD'?undefined:audio.bytes)
}

export async function coreSpeech(store:IdentityStore,req:IncomingMessage,res:ServerResponse) {
  const token=/^Token ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1]
  if (!token) return fail(res,401,'请先登录')
  if (req.url!==endpoint) return asset(store,token,req,res)
  if (req.method!=='POST') return fail(res,405,'仅支持 POST')
  const raw=await readBlobBody(req,262144,5000)
  const controller=new AbortController()
  res.once('close',()=>controller.abort())
  const result=await renderSpeech(store,token,JSON.parse(raw.toString()),controller.signal)
  if ('error' in result) return fail(res,result.status,result.error)
  return res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify(result))
}

export async function renderSpeech(store:IdentityStore,token:string,body:unknown,signal:AbortSignal) {
  const input=synthesisInput.safeParse(body)
  if (!input.success) return {status:400,error:'语音参数无效'}
  const auth=store.authenticated(token,(db,id)=>({profile:synthesisProfile(db,id,input.data)}))
  if (!auth) return {status:401,error:'登录已失效'}
  const profile=auth.profile
  if (!profile) return {status:404,error:'语音配置不可用'}
  if (!store.mediaRoot) return {status:503,error:'未配置媒体目录'}
  const jobs=pending.get(store)??new Set<string>()
  if (jobs.has(profile.key)) return {status:409,error:'语音正在合成'}
  if (jobs.size>=4) return {status:429,error:'语音合成繁忙'}
  pending.set(store,jobs)
  jobs.add(profile.key)
  try {
    const hit=await cachedSpeech(store,profile,input.data.text)
    if (hit) return hit
    signal.throwIfAborted()
    const audio=profile.engine==='gsv' ? await synthesizeGsv(profile.config,input.data.text,signal)
      : await synthesizeSystem(profile.url,profile.timeout,profile.body,signal)
    signal.throwIfAborted()
    return await saveSpeech(store,token,profile,input.data,audio)
  } catch {
    return {status:502,error:'语音合成或缓存失败'}
  } finally {
    jobs.delete(profile.key)
  }
}
