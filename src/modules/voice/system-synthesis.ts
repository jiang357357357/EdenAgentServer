import { z } from 'zod'
import { gsvResponse } from './gsv-client.ts'

const audio=z.object({success:z.literal(true),audio_data:z.string().min(4).max(33554432),
  duration:z.number().finite().nonnegative().nullish()})

export async function synthesizeSystem(serviceUrl:string,timeoutSeconds:number,body:unknown,signal:AbortSignal) {
  const url=new URL(serviceUrl)
  if (!['http:','https:'].includes(url.protocol)||url.username||url.password) throw Error('语音服务地址无效')
  const {bytes,mime}=await gsvResponse({serviceUrl,timeoutSeconds:Math.min(120,timeoutSeconds)},'',signal,body)
  if (mime!=='application/json') return {bytes,mime,durationMs:null}
  const result=audio.parse(JSON.parse(bytes.toString()))
  const encoded=result.audio_data.split(',').at(-1)!
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw Error('音频编码无效')
  return {bytes:Buffer.from(encoded,'base64'),mime:'audio/wav',durationMs:result.duration==null?null:Math.round(result.duration*1000)}
}
