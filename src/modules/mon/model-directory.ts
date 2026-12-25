import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { shanghaiTime, type IdentityStore } from '../accounts/index.ts'
import { manageModel } from './model-management.ts'
import { metadataPath, providerMetadata } from './provider-metadata.ts'
import { speechPath, speechConfigs } from './speech-configs.ts'
import { discoveryPath, modelDiscovery } from './model-discovery.ts'

const listPath = '/api/ai/entities/'
const item = /^\/api\/ai\/entities\/([1-9]\d*)\/$/
const selection = /^\/api\/ai\/entities\/([1-9]\d*)\/set-(choice|vision)-default\/$/
const columns = `SELECT e.id,e.ai_name,e.vendor,e.ai_model,e.status,e.is_multimodal,
  e.is_choice_default,e.is_vision_default,e.last_activity,
  (SELECT COUNT(*) FROM ai_ai_entity_characters c WHERE c.aientity_id=e.id) AS character_count
  FROM ai_ai_entity e WHERE e.user_id=?`

export function modelDirectoryPath(url:string) {
  return url === listPath || selection.test(url) || item.test(url) || metadataPath(url) || speechPath(url) || discoveryPath(url)
}

// Public list responses deliberately omit endpoints, credentials and arbitrary provider parameters.
function summary(row:Record<string,SQLOutputValue>) {
  return {...row, is_multimodal:Boolean(row.is_multimodal), is_choice_default:Boolean(row.is_choice_default),
    is_vision_default:Boolean(row.is_vision_default), last_activity:shanghaiTime(row.last_activity)}
}

export function modelSummaries(db:DatabaseSync, owner:number) {
  return db.prepare(columns+' ORDER BY e.last_activity DESC').all(owner).map(summary)
}

function choose(db:DatabaseSync, owner:number, key:string, vision:boolean) {
  const row = db.prepare(columns+' AND e.id=?').get(owner,key)
  if (!row) return {status:404,data:{detail:'AI 配置不存在'}}
  if (row.status !== 'active') return {status:400,data:{detail:'只能选择活跃的 AI 配置'}}
  if (vision && !row.is_multimodal) return {status:400,data:{detail:'默认视觉模型必须启用多模态能力'}}
  const field = vision ? 'is_vision_default' : 'is_choice_default'
  db.prepare(`UPDATE ai_ai_entity SET ${field}=0 WHERE user_id=? AND ${field}=1 AND id<>?`).run(owner,key)
  if (!row[field]) {
    const now = new Date().toISOString().replace('T',' ').replace('Z','000')
    db.prepare(`UPDATE ai_ai_entity SET ${field}=1,updated_at=? WHERE user_id=? AND id=?`).run(now,owner,key)
  }
  return {status:200,data:summary({...row,[field]:1})}
}

export function modelDirectory(store:IdentityStore, token:string, method:string, url:string, desktop?:{body:unknown}) {
  if (discoveryPath(url)) return modelDiscovery(store,token,method,url,desktop?.body,!!desktop)
  return store.authenticated(token,(db,owner)=>{
    if (speechPath(url)) return desktop ? speechConfigs(db,owner,url,method,desktop.body) : {status:404,data:{detail:'未开放此接口'}}
    if (method === 'GET' && metadataPath(url)) return {status:200,data:providerMetadata(url,db,owner)}
    if (method === 'GET' && url === listPath) return {status:200,data:modelSummaries(db,owner)}
    const match = selection.exec(url)
    if (method === 'POST' && match) return choose(db,owner,match[1]!,match[2]==='vision')
    const id = item.exec(url)?.[1]
    if (desktop && (id || url===listPath)) return manageModel(db,owner,method,id,desktop.body)
    if (id) return {status:404,data:{detail:'未开放此接口'}}
    return {status:405,data:{detail:'请求方式无效'}}
  }) ?? {status:401,data:{detail:'请先登录'}}
}
