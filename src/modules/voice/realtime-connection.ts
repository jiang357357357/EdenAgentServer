import { WebSocket } from 'ws'
import type { RawData } from 'ws'
import type { GsvSttConfig } from '@eden/api'
import { transcribeRecording } from './transcribe.ts'
import { EventEmitter } from 'node:events'
interface Peer {
  readonly readyState:number
  readonly bufferedAmount:number
  send(data:Buffer|string,options:{binary:boolean}):void
  close(code?:number):void
  on(event:'message',handler:(data:RawData,binary:boolean)=>void):unknown
  on(event:'error'|'close',handler:()=>void):unknown
}
const bytes = (raw: RawData) => Array.isArray(raw) ? Buffer.concat(raw) : Buffer.from(raw as ArrayBuffer)
export function bridgeTranscription(client: Peer, url: string, config?: GsvSttConfig, initial?:{id:number;endSilence:number;mobile:boolean}): () => void {
  const abort = new AbortController()
  const upstream = new WebSocket(url, { followRedirects: false, handshakeTimeout: 10000, maxPayload: 2 * 1024 * 1024 })
  const recording: Buffer[] = []
  let size = 0, started = false, finishing = false, closed = false
  const timer = setTimeout(() => fail('Transcription session exceeded 30 minutes'), 30 * 60 * 1000)
  timer.unref()
  function send(socket: Peer, data: Buffer | string, binary = false) {
    if (socket.readyState !== WebSocket.OPEN) throw new Error('Transcription connection is not ready')
    if (socket.bufferedAmount + Buffer.byteLength(data) > 4 * 1024 * 1024) throw new Error('Transcription connection is too slow')
    socket.send(data, { binary })
  }
  function cleanup() {
    if (closed) return
    closed = true; clearTimeout(timer); abort.abort(); recording.length = 0
    upstream.terminate(); client.close()
  }
  function fail(message: string) {
    if (closed) return
    if (client.readyState === WebSocket.OPEN) client.send(JSON.stringify({ type: 'error', message }),{binary:false})
    cleanup()
  }
  async function finish() {
    finishing = true; upstream.close()
    try {
      const text = await transcribeRecording(config!, Buffer.concat(recording), abort.signal)
      send(client, JSON.stringify({ type: 'final_result', status: 'stopped', final_text: text, source: 'offline-complete-audio' }))
      cleanup()
    } catch { fail('GSV complete recording transcription failed') }
  }
  function begin(config:GsvSttConfig,id:number,silence:unknown) {
      const endSilence = typeof silence === 'number' && Number.isFinite(silence)
        ? Math.max(300, Math.min(5000, Math.round(silence))) : config.endSilenceMs
      const vad = { chunk_ms: config.chunkMs, min_speech_duration_ms: config.minSpeechDurationMs,
        preroll_ms: config.prerollMs, speech_noise_threshold: config.speechNoiseThreshold }
      send(upstream, JSON.stringify({ command: 'start', language: config.language, model_type: config.modelType,
        model_size: config.modelSize, precision: config.precision, end_silence_ms: endSilence, vad }))
      started = true
      send(client, JSON.stringify({ type: 'status', status: 'started', config_id: id, realtime_vad: { end_silence_ms: endSilence, ...vad },
        input_behavior: { session_end_silence_ms: config.sessionEndSilenceMs, auto_finish: config.autoFinish, auto_send: config.autoSend } }))
  }
  upstream.on('open', () => {
    if (config) {
      try {
        if (initial) begin(config,initial.id,initial.endSilence)
        else send(client, JSON.stringify({ type: 'connection', status: 'connected', message: '本地 GSV 实时 STT 已就绪' }))
      }
      catch { cleanup() }
    }
  })
  client.on('message', (raw, binary) => {
    if (closed || finishing) return
    try {
      const data = bytes(raw)
      if (!config) { send(upstream, data, binary); return }
      if (binary) {
        if (!started || data.length % 2) throw new Error('Send start before PCM16 audio')
        size += data.length
        if (oversized(size,data.length,initial?.mobile)) { client.close(1009); cleanup(); return }
        recording.push(data); send(upstream, data, true); return
      }
      const payload = JSON.parse(data.toString('utf8')) as Record<string, unknown>
      if (payload.command === 'stop' && started) { void finish(); return }
      if (payload.command !== 'start' || started) throw new Error('Invalid transcription command')
      begin(config,0,payload.end_silence_ms)
    } catch { fail('Invalid audio stream command or upstream connection unavailable') }
  })
  upstream.on('message', (raw, binary) => {
    if (closed || finishing) return
    try { send(client, bytes(raw), binary) } catch { cleanup() }
  })
  upstream.on('error', () => { if (!finishing) fail('Upstream transcription connection failed') })
  upstream.on('close', () => { if (!finishing) cleanup() })
  client.on('error', cleanup); client.on('close', cleanup)
  return cleanup
}

function oversized(total:number,length:number,mobile?:boolean) {
  return mobile ? length===0 || length>16384 || total>120*32000 : total>64*1024*1024
}

export function mobileTranscription(config:GsvSttConfig,id:number,emit:(event:unknown)=>void,signal:AbortSignal) {
  signal.throwIfAborted()
  const url = new URL('/ws/asr/final',config.serviceUrl)
  url.protocol = url.protocol==='https:'?'wss:':'ws:'
  const channel = new EventEmitter()
  let closed = false
  const peer:Peer = {
    get readyState(){return closed?WebSocket.CLOSED:WebSocket.OPEN},
    bufferedAmount:0,
    send(data){ if (!closed) emit(JSON.parse(data.toString())) },
    on:channel.on.bind(channel),
    close(){ closed = true; channel.removeAllListeners() },
  }
  const close = bridgeTranscription(peer,url.href,config,{id,endSilence:config.endSilenceMs,mobile:true})
  signal.addEventListener('abort',close,{once:true})
  return {
    audio(chunk:Buffer){if (closed) throw new Error('语音连接已关闭');channel.emit('message',chunk,true)},
    stop(){channel.emit('message',Buffer.from('{"command":"stop"}'),false)},
    close,
  }
}
