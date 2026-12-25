import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { gsvTtsConfigSchema, OperationFailure, toJson, type GsvTtsConfig, type VoiceSynthesizeInput } from '@eden/api'
import { MonHttpError } from '@eden/integrations'
import type { MonOperationRepository } from './operation-repository.ts'

type Config = GsvTtsConfig & { worldId?: number|string }
interface SpeechProfiles { speechProfile(id:string|number,signal:AbortSignal):Promise<Config|null> }
export type Synthesize = (config:Config,text:string,signal:AbortSignal)=>Promise<{bytes:Buffer;mime:string;durationMs:number|null}>
const truth = (value:unknown)=>['1','true','on','yes'].includes(String(value).toLowerCase())

export function speechProfile(db:DatabaseSync,owner:number,id:string|number):Config|null {
  const row = db.prepare('SELECT * FROM tts_user_config WHERE user_id=? AND id=?').get(owner,id)
  if (!row) throw new MonHttpError(404)
  if (row.vendor!=='mongsv') return null
  const vendor = JSON.parse(String(row.vendor_params))
  const p = {...vendor,...JSON.parse(String(row.default_params))}
  const serviceUrl = String(row.service_url).replace(/\/+$/,'').replace(/^(https?:\/\/[^/]+)\/(\d+)$/,'$1:$2')
  const config = gsvTtsConfigSchema.safeParse({
    serviceUrl,version:row.version || 'v2ProPlus',world:vendor.world,role:row.default_role,
    emotion:row.default_emotion,textLanguage:row.text_language,speed:row.default_speed,timeoutSeconds:row.timeout,
    topK:p.top_k,topP:p.top_p,temperature:p.temperature,sampleSteps:p.sample_steps,pauseSeconds:p.pause_second,
    cutMethod:p.how_to_cut,superResolution:truth(p.if_sr),referenceFree:truth(p.ref_free),freeze:truth(p.if_freeze),
  })
  if (!config.success) return null
  const worldId = vendor.world_id
  if (worldId && typeof worldId!=='string' && typeof worldId!=='number') return null
  return worldId ? {...config.data,worldId} : config.data
}

export async function prepareNativeSpeech(client:SpeechProfiles,operations:MonOperationRepository,input:VoiceSynthesizeInput,
  signal:AbortSignal,synthesize:Synthesize) {
  const config = await client.speechProfile(input.configId,signal)
  if (!config) return
  const fingerprint = createHash('sha256').update(JSON.stringify(config)).digest('hex')
  return {fingerprint,async run(active:AbortSignal) {
    const current = await client.speechProfile(input.configId,active)
    if (JSON.stringify(current)!==JSON.stringify(config)) throw new Error('语音配置已更改，请重新合成')
    active.throwIfAborted()
    const endpoint = '/api/synthesis/role-emotion'
    const id = operations.begin(input.sessionId,endpoint,toJson({messageId:input.messageId,segmentGroupId:input.segmentGroupId,
      groupIndex:input.groupIndex,sequence:input.sequence,configId:input.configId}),'voice.synthesize')
    try {
      const audio = await synthesize(config,input.text,active)
      operations.finish(id,'applied')
      return audio
    } catch (cause) {
      operations.finish(id,'unknown','GSV 语音结果未确认')
      throw new OperationFailure('GSV 语音结果未确认，请检查语音服务和角色配置。',{
        endpoint,kind:'speech_synthesis',outcome:'unknown',retryable:false,
      },{cause})
    }
  }}
}
