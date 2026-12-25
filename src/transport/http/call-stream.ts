import { setTimeout as delay } from 'node:timers/promises'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { MonServiceIdentity } from '@eden/integrations'
import { z } from 'zod'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { beginCallTurn, finishCallTurn, callScope } from '../../modules/calls/index.ts'
import { readBlobBody } from './blob-body.ts'
import { renderSpeech } from './core-speech.ts'
import { voiceClient } from './external-bindings.ts'

export const callStreamPath=/^\/api\/calls\/sessions\/([1-9]\d*)\/chat\/$/
const body=z.object({user_input:z.string().trim().max(32000).default('')}).strict()
const result=z.object({status:z.string(),text:z.string().trim().max(32000).optional()})
type Scope=ReturnType<typeof callScope>&{request_id:string}
type Send=(raw:unknown,signal?:AbortSignal)=>Promise<unknown>
const services=new WeakMap<IdentityStore,{user:string;send:Send;active:Map<number,AbortController>}>()

export function attachCalls(store:IdentityStore,identity?:MonServiceIdentity,port?:number) {
  if (!identity || !port) return
  const active=new Map<number,AbortController>()
  services.set(store,{user:identity.userId,send:voiceClient(identity,port).dispatch,active})
  return ()=>{
    for (const controller of active.values()) controller.abort()
    if (services.get(store)?.active===active) services.delete(store)
  }
}

export async function closeCall(store:IdentityStore,session:Record<string,unknown>) {
  const service=services.get(store)
  const scope=callScope(session)
  if (!service || service.user!==scope.user_id) return
  service.active.get(Number(session.id))?.abort()
  await service.send({...scope,request_id:'opening',action:'close'},AbortSignal.timeout(2000)).catch(()=>undefined)
}

function reject(res:ServerResponse,status:number) {
  res.writeHead(status,{'Content-Type':'application/json'}).end(JSON.stringify({error:'通话不可用，请检查账号、通话状态和服务配置'}))
}

async function reply(send:Send,scope:Scope,text:string,signal:AbortSignal) {
  signal.throwIfAborted()
  let output=result.parse(await send({...scope,action:'submit',...(text?{text}:{})},signal))
  while (['queued','running','held'].includes(output.status)) {
    await delay(250,undefined,{signal})
    output=result.parse(await send({...scope,action:'status'},signal))
  }
  signal.throwIfAborted()
  if (output.status!=='completed' || !output.text) throw Error('无有效回复')
  return output.text
}

async function stream(store:IdentityStore,token:string,id:number,text:string,res:ServerResponse) {
  const service=services.get(store)
  const turn=beginCallTurn(store,token,id,text,!!service?.active.has(id),service?.user)
  if (!turn) return reject(res,401)
  if (!turn.scope || !service) return reject(res,turn.error??503)
  const controller=new AbortController()
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(180000)])
  res.once('close',()=>controller.abort())
  res.writeHead(200,{'Content-Type':'text/event-stream; charset=utf-8','X-Accel-Buffering':'no'})
  const emit=(event:unknown)=>res.write('data: '+JSON.stringify(event)+'\n\n')
  emit({type:'thinking'})
  service.active.set(id,controller)
  try {
    const content=await reply(service.send,turn.scope,text,signal)
    const audio=await renderSpeech(store,token,{text:content,config_id:turn.config},signal)
    signal.throwIfAborted()
    if ('error' in audio && !text) throw Error('无法播放开场语音')
    const saved=finishCallTurn(store,token,id,turn.scope.call_id,content,'error' in audio?undefined:audio)
    if (!saved) throw Error('通话已失效')
    emit({type:'content_delta',full_content:content})
    if (saved.segment) emit({...saved.segment,type:'audio_segment',message_id:saved.key,segment_id:saved.segment.id})
    emit({...saved.message,type:'character_response'})
  } catch {
    if (!res.destroyed) emit({type:'error',error:'通话回复失败，请检查语音服务及角色配置'})
    await service.send({...turn.scope,action:'cancel'},AbortSignal.timeout(2000)).catch(()=>undefined)
  } finally {
    service.active.delete(id)
    res.end()
  }
}

export async function callStream(store:IdentityStore,req:IncomingMessage,res:ServerResponse,id:number) {
  if (req.method!=='POST') return reject(res,405)
  const token=/^Token ([a-f0-9]{40}|[a-f0-9]{64})$/.exec(req.headers.authorization??'')?.[1]
  if (!token) return reject(res,401)
  const input=body.safeParse(JSON.parse((await readBlobBody(req,262144,5000)).toString()))
  if (!input.success || !Number.isSafeInteger(id)) return reject(res,400)
  if (!res.destroyed) await stream(store,token,id,input.data.user_input,res)
}
