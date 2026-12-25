import { gsvSttConfigSchema, voiceServiceUrlSchema, type GsvSttConfig } from '@eden/api'
import { z } from 'zod'
import type { DatabaseSync } from 'node:sqlite'
import type { IdentityStore } from '../accounts/index.ts'
import catalog from './provider-catalog.json' with {type:'json'}
import { speechConfigs } from './speech-configs.ts'

type Kind = 'tts'|'stt'
const formRoute = /^\/api\/(tts|stt)\/configs\/(probe_service|form_template)\/(?:\?[^#\\\r\n]*)?$/
const healthRoute = /^\/api\/core\/health\/(tts|stt)\/(?:\?[^#\\\r\n]*)?$/
export const transcriptionPath = '/api/stt/configs/transcribe/'
export const speechRequestPath = (path:string)=>path===transcriptionPath || formRoute.test(path) || healthRoute.test(path)
const denied = {status:405,data:{detail:'请求方式无效'}}
const unauthorized = {status:401,data:{detail:'请先登录'}}
const input = z.object({
  config_id:z.coerce.number().int().positive().safe().nullish(),
  audio_data:z.string().trim().min(4).max(11200000),language:z.string().trim().max(32).default('auto'),
  extra_params:z.record(z.string(),z.unknown()).default({}),
})

type Send = (config:GsvSttConfig,data:Buffer,signal:AbortSignal)=>Promise<{
  text:string;success:boolean;language?:string|null|undefined;confidence?:number|null|undefined;
  segments?:unknown[]|undefined;processing_time?:unknown
}>

function configRow(db:DatabaseSync,owner:number,kind:Kind,id?:number|null) {
  const sql = 'SELECT * FROM '+kind+'_user_config WHERE user_id=? '
  return id ? db.prepare(sql+'AND id=?').get(owner,id)
    : db.prepare(sql+'ORDER BY updated_at DESC,id DESC LIMIT 1').get(owner)
}

function recording(db:DatabaseSync,owner:number,request:z.infer<typeof input>) {
  if (!request.config_id) speechConfigs(db,owner,'/api/stt/configs/default/','GET',{})
  const row = configRow(db,owner,'stt',request.config_id)
  if (!row || row.vendor!=='gsv') return null
  const params = {...request.extra_params,...JSON.parse(String(row.vendor_params)),...JSON.parse(String(row.default_params))}
  return gsvSttConfigSchema.parse({serviceUrl:row.service_url,timeoutSeconds:row.timeout,retryCount:row.retry_count,
    language:request.language==='auto'?row.default_language:request.language,
    modelType:params.model_type,modelSize:params.model_size,precision:params.precision})
}

async function transcribe(store:IdentityStore,token:string,body:unknown,send:Send,signal:AbortSignal) {
  const parsed = input.safeParse(body)
  const invalid = {status:400,data:{audio_data:['无效的音频或识别参数']}}
  if (!parsed.success) return invalid
  const wav = Buffer.from(parsed.data.audio_data,'base64')
  if (!wav.length || wav.toString('base64')!==parsed.data.audio_data) return invalid
  const config = store.authenticated(token,(db,owner)=>recording(db,owner,parsed.data))
  if (!config) return {status:200,data:{success:false,error_message:'未找到可用的 GSV 配置'}}
  try {
    const result = await send(config,wav,signal)
    return {status:200,data:{success:result.success,text:result.text,confidence:result.confidence ?? 0,
      language:result.language ?? config.language,error_message:result.success?'':'GSV 转录失败',
      metadata:{segments:result.segments ?? [],processing_time:result.processing_time ?? null}}}
  } catch { return {status:200,data:{success:false,error_message:'GSV 转录失败'}} }
}

async function healthy(url:unknown,signal:AbortSignal) {
  const parsed = voiceServiceUrlSchema.safeParse(url)
  if (!parsed.success) return false
  try {
    const response = await fetch(parsed.data+'/health',{redirect:'error',signal:AbortSignal.any([signal,AbortSignal.timeout(5000)])})
    await response.body?.cancel()
    return response.status===200
  } catch {return false}
}

function form(path:string,method:string,query:URLSearchParams) {
  const [,kind,operation] = formRoute.exec(path)!
  const probe = operation==='probe_service'
  if (method!==(probe?'POST':'GET')) return denied
  const action = probe?'create':query.get('type') ?? 'create'
  if (action!=='create' && action!=='edit') return {status:400,data:{success:false,error_message:'不支持的表单类型'}}
  return {status:200,data:{success:true,...catalog.speech[kind as Kind][action]}}
}

export async function speechRequest(store:IdentityStore,token:string,path:string,method:string,body:unknown,
  desktop:boolean,send:Send,signal:AbortSignal) {
  if (!store.authenticated(token,(_,id)=>id)) return unauthorized
  if (path===transcriptionPath) return method==='POST'?transcribe(store,token,body,send,signal):denied
  const query = new URL(path,'http://localhost').searchParams
  const kind = healthRoute.exec(path)?.[1] as Kind|undefined
  if (!kind) return form(path,method,query)
  if (!desktop || method!=='GET') return denied
  const id = query.get('config_id')
  if (id && !/^[1-9]\d*$/.test(id)) return {status:400,data:{detail:'配置编号无效'}}
  const row = store.authenticated(token,(db,owner)=>configRow(db,owner,kind,id?Number(id):undefined))
  const ok = await healthy(row?.service_url,signal)
  return {status:200,data:{success:true,service_type:kind,healthy:ok,message:ok?'连接正常':'连接失败'}}
}
