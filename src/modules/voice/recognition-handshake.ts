import type { GsvSttConfig } from '@eden/api'
import { WebSocket } from 'ws'
import { z } from 'zod'
import { bridgeTranscription } from './realtime-connection.ts'

export type RecognitionSource = (id:number|undefined,signal:AbortSignal)=>Promise<{id:number;config:GsvSttConfig}>
const start = z.object({
  command:z.literal('start'),config_id:z.number().int().safe().nonnegative().nullish(),
  end_silence_ms:z.number().finite().nullish(),vad:z.object({
    min_speech_duration_ms:z.number().int().min(100).max(2000),preroll_ms:z.number().int().min(0).max(3000),
    chunk_ms:z.number().int().min(100).max(1000),speech_noise_threshold:z.number().min(0.1).max(1),
    end_silence_ms:z.number().finite(),
  }).partial().nullish(),
})

function settings(config:GsvSttConfig,vad:z.infer<typeof start>['vad']) {
  return {...config,chunkMs:vad?.chunk_ms ?? config.chunkMs,
    prerollMs:vad?.preroll_ms ?? config.prerollMs,minSpeechDurationMs:vad?.min_speech_duration_ms ?? config.minSpeechDurationMs,
    speechNoiseThreshold:vad?.speech_noise_threshold ?? config.speechNoiseThreshold}
}

export function startRecognition(client:WebSocket,resolve:RecognitionSource,mobile=false) {
  const abort = new AbortController()
  let stop:(()=>void)|undefined
  const timeout = setTimeout(()=>client.close(1008,'Missing start command'),15000)
  const close = ()=>{clearTimeout(timeout);abort.abort();stop?.();client.close()}
  client.once('close',close)
  client.on('error',close)
  client.once('message',async(raw,binary)=>{
    client.pause()
    try {
      if (binary || !Buffer.isBuffer(raw) || raw.length>8192) throw new Error('Invalid start frame')
      const data = JSON.parse(raw.toString('utf8'))
      const payload = start.parse(mobile ? {command:data.command} : data)
      const {config,id} = await resolve(payload.config_id ?? undefined,abort.signal)
      if (abort.signal.aborted || client.readyState!==WebSocket.OPEN) return
      const url = new URL('/ws/asr/final',config.serviceUrl)
      url.protocol = url.protocol==='https:'?'wss:':'ws:'
      const vad = payload.vad
      const effective = settings(config,vad)
      stop = bridgeTranscription(client,url.href,effective,{id,mobile,endSilence:payload.end_silence_ms ?? vad?.end_silence_ms ?? config.endSilenceMs})
    } catch {
      if (client.readyState===WebSocket.OPEN) client.send(JSON.stringify({type:'error',message:'无法启动实时识别，请检查账号和 GSV 配置'}))
      close()
    } finally { clearTimeout(timeout);client.resume() }
  })
  client.send(JSON.stringify({type:'connection',status:'connected'}))
  return close
}
