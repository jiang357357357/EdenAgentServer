import { rpcMethods, toJson, type JsonValue } from '@eden/api'
import type { VoiceConfigRepository, VoiceService, SpeechService, VoiceCallService } from '../../modules/voice/index.ts'
import { contractHandler } from './contract-handler.ts'
export function voiceRoutes(config: VoiceConfigRepository, voice: VoiceService, speech: SpeechService, calls: VoiceCallService): Record<string, (raw: JsonValue) => Promise<JsonValue>> {
  return {
    'voice.call.open': contractHandler(rpcMethods['voice.call.open'], input => calls.open(input.sessionId, input.callId, 'desktop', input.awaitAnswer)),
    'voice.call.answer': contractHandler(rpcMethods['voice.call.answer'], input => calls.answer(input.sessionId, input.callId)),
    'voice.call.submit': contractHandler(rpcMethods['voice.call.submit'], input => calls.submit(input.sessionId, input.callId, input.requestId, input.text,
      input.environment === undefined ? undefined : toJson(input.environment))),
    'voice.call.close': contractHandler(rpcMethods['voice.call.close'], input => calls.end(input.sessionId, input.callId)),
    'voice.tts.cancel': contractHandler(rpcMethods['voice.tts.cancel'], input => speech.cancel(input)),
    'voice.tts.synthesize': contractHandler(rpcMethods['voice.tts.synthesize'], input => speech.synthesize(input)),
    'voice.tts.list_segments': contractHandler(rpcMethods['voice.tts.list_segments'], input => speech.list(input)),
    'voice.gsv.discover': contractHandler(rpcMethods['voice.gsv.discover'], input => voice.discover(input)),
    'voice.stt.discover': contractHandler(rpcMethods['voice.stt.discover'], input => voice.discoverStt(input)),
    'voice.stt.test': contractHandler(rpcMethods['voice.stt.test'], input => voice.testStt(input)),
    'voice.gsv.preview': contractHandler(rpcMethods['voice.gsv.preview'], input => voice.preview(input)),
    'voice.config.read': contractHandler(rpcMethods['voice.config.read'], () => config.read()),
    'voice.tts.config.update': contractHandler(rpcMethods['voice.tts.config.update'], input => config.update('tts', input)),
    'voice.stt.config.update': contractHandler(rpcMethods['voice.stt.config.update'], input => config.update('stt', input)),
  }
}
