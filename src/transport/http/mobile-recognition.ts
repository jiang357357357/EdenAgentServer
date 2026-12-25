import type { AccountRuntimes } from '../../bootstrap/account-runtimes.ts'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import { recognitionProfile } from '../../modules/mon/index.ts'
import { mobileTranscription } from '../../modules/voice/index.ts'
import { mobileVoiceAdapter } from './external-mobile.ts'

export function mobileRecognition(store:IdentityStore,runtimes:AccountRuntimes) {
  return mobileVoiceAdapter(runtimes,async(userId,configId,emit,signal)=>{
    signal.throwIfAborted()
    if (!Number.isSafeInteger(configId) || configId<1) throw new Error('语音识别配置无效')
    const {config,id} = store.readOnly(db=>recognitionProfile(db,Number(userId),configId))
    return mobileTranscription(config,id,emit,signal)
  })
}
