import type { DatabaseSync } from 'node:sqlite'
import type { IdentityStore } from './identity-store.ts'

function voice(db:DatabaseSync,user:number,table:'tts_user_config'|'stt_user_config') {
  return db.prepare('SELECT id,config_name,vendor,created_at,service_url FROM '+table+' WHERE user_id=? ORDER BY updated_at DESC')
    .all(user).map(row=>({...row,created_at:String(row.created_at).replace(' ','T').replace(/\.000000$/,'')+'+00:00'}))
}

export function serviceConfigs(store:IdentityStore,token:string,path:string) {
  return store.authenticated(token,(db,user)=>{
    const tts_configs = voice(db,user,'tts_user_config')
    const stt_configs = voice(db,user,'stt_user_config')
    const ai_entities = db.prepare('SELECT id,ai_name,ai_model,status,total_messages FROM ai_ai_entity WHERE user_id=? ORDER BY last_activity DESC').all(user)
    if (path==='/api/users/configs/') return {tts_configs,stt_configs,ai_entities}
    if (path==='/api/users/configs-stats/') return {tts_count:tts_configs.length,stt_count:stt_configs.length,ai_count:ai_entities.length}
    return tts_configs.length+stt_configs.length+ai_entities.length
      ? {score:100,status:'良好',reasons:[]} : {score:80,status:'一般',reasons:['未配置任何 AI 服务']}
  })
}
