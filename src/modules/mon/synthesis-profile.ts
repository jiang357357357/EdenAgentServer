import { createHash } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { speechProfile } from './native-speech.ts'

const option=z.string().trim().min(1).max(128).nullish()
export const synthesisInput=z.object({text:z.string().trim().min(1).max(32000),
  config_id:z.coerce.number().int().positive().safe().nullish(),role:option,emotion:option,
  speed:z.number().min(0.1).max(3).nullish(),text_language:option})
type Input=z.infer<typeof synthesisInput>
const hash=(value:string)=>createHash('sha256').update(value).digest('hex')

export function synthesisProfile(db:DatabaseSync,owner:number,input:Input) {
  const query='SELECT * FROM tts_user_config WHERE user_id=? '
  const row=input.config_id ? db.prepare(query+'AND id=?').get(owner,input.config_id)
    : db.prepare(query+'ORDER BY updated_at DESC,id DESC LIMIT 1').get(owner)
  if (!row) return
  const id=Number(row.id),textHash=hash(input.text)
  const params={role:input.role??String(row.default_role),emotion:input.emotion??String(row.default_emotion),
    speed:input.speed??Number(row.default_speed),text_language:input.text_language??String(row.text_language)}
  const fingerprint=hash(JSON.stringify([owner,id,row.vendor,row.version,row.service_url,row.vendor_params,row.default_params]))
  const key=hash(JSON.stringify(['agent-audio-v1',fingerprint,textHash,params]))
  const common={id,owner,key,textHash,fingerprint,params}
  if (row.vendor==='monsystem') return {...common,engine:'system' as const,url:String(row.service_url),
    timeout:Number(row.timeout),body:{text:input.text,...params,...JSON.parse(String(row.vendor_params)),...JSON.parse(String(row.default_params))}}
  const config=speechProfile(db,owner,id)
  if (!config) return
  return {...common,engine:'gsv' as const,config:{...config,role:params.role,emotion:params.emotion,
    speed:params.speed,textLanguage:params.text_language}}
}
