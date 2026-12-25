import { gsvSttConfigSchema } from '@eden/api'
import type { DatabaseSync } from 'node:sqlite'

export function recognitionProfile(db:DatabaseSync,owner:number,id?:number) {
  const sql = 'SELECT * FROM stt_user_config WHERE user_id=? '
  const row = id ? db.prepare(sql+'AND id=?').get(owner,id)
    : db.prepare(sql+'ORDER BY updated_at DESC,id DESC LIMIT 1').get(owner)
  if (!row || row.vendor!=='gsv') throw new Error('未找到当前账号的 GSV 识别配置')
  const params = JSON.parse(String(row.vendor_params)) ?? {}
  const vad = params.realtime_vad ?? {}
  const config = gsvSttConfigSchema.parse({
    serviceUrl:row.service_url,timeoutSeconds:row.timeout,retryCount:row.retry_count,
    language:row.default_language || 'zh',modelType:params.model_type,modelSize:params.model_size,precision:params.precision,
    endSilenceMs:vad.end_silence_ms,sessionEndSilenceMs:vad.session_end_silence_ms,
    minSpeechDurationMs:vad.min_speech_duration_ms,prerollMs:vad.preroll_ms,chunkMs:vad.chunk_ms,
    speechNoiseThreshold:vad.speech_noise_threshold,autoFinish:vad.auto_finish,autoSend:vad.auto_send,
  })
  return {config,id:Number(row.id)}
}
