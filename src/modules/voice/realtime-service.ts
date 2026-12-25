import type { WebSocket } from 'ws'
import type { SessionRepository } from '../sessions/index.ts'
import type { VoiceConfigRepository } from './config-repository.ts'
import { bridgeTranscription } from './realtime-connection.ts'
import { startRecognition, type RecognitionSource } from './recognition-handshake.ts'
export class RealtimeVoiceService {
  private readonly active = new Map<WebSocket, () => void>()
  private closed = false
  constructor(private readonly sessions: SessionRepository, private readonly config: VoiceConfigRepository,
    private readonly monUrl: (sessionId: string) => string | Promise<string|RecognitionSource>) {}
  async prepare(sessionId: string): Promise<(client: WebSocket) => void> {
    if (this.closed || this.active.size >= 4) throw new Error('Transcription service unavailable or full')
    const session = this.sessions.read(sessionId)
    const config = session.runtimeOrigin === 'local' ? this.config.read().stt : undefined
    const source = config ? config.serviceUrl : await this.monUrl(sessionId)
    const url = typeof source==='string' ? new URL(source) : undefined
    if (config && url) { url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'; url.pathname = '/ws/asr/final' }
    return client => {
      if (this.closed || this.active.size >= 4) { client.close(1013, 'Transcription capacity reached'); return }
      try {
        this.active.set(client, typeof source==='function' ? startRecognition(client,source) : bridgeTranscription(client, url!.href, config))
        client.once('close', () => this.active.delete(client))
      } catch { client.close(1011, 'Transcription connection failed') }
    }
  }
  close() { this.closed = true; for (const stop of this.active.values()) stop(); this.active.clear() }
}
