import type { IdentityStore } from '../../modules/accounts/index.ts'
import { speechProfile } from '../../modules/mon/index.ts'
import { devicePcm, synthesizeGsv } from '../../modules/voice/index.ts'
import type { Speech } from './external-esp-audio.ts'

export function deviceSpeech(store:IdentityStore):Speech {
  return async (scope,text,signal)=>{
    signal.throwIfAborted()
    const owner=Number(scope.user_id)
    const resolve=()=>store.readOnly(db=>{
      const role=db.prepare('SELECT tts_config_id FROM characters_character WHERE creator_id=? AND id=?')
        .get(owner,scope.character_id)
      if (!role) throw Error('绑定角色已失效')
      const id=role.tts_config_id ?? db.prepare('SELECT id FROM tts_user_config WHERE user_id=? ORDER BY updated_at DESC,id DESC LIMIT 1')
        .get(owner)?.id
      return id ? speechProfile(db,owner,Number(id)) : null
    })
    const config=resolve()
    if (!config) return null
    const result=await synthesizeGsv(config,text,signal)
    signal.throwIfAborted()
    if (JSON.stringify(config)!==JSON.stringify(resolve())) throw Error('设备语音配置已变更')
    return devicePcm(result.bytes)
  }
}
