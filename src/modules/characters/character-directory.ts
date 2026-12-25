import { type IdentityStore, servicePage, shanghaiTime } from '../accounts/index.ts'
import type { DatabaseSync } from 'node:sqlite'
import { media, ownedSummaries } from './character-summary.ts'
import { detail } from './character-detail.ts'
import { ensureGroups, patchGroup, stickers } from './character-actions.ts'
import { costumes } from './character-visuals.ts'
import { ensureCostume, writeCharacter } from './character-write.ts'
import { deleteCharacter, duplicateCharacter } from './character-lifecycle.ts'

const reply = (status:number,data:unknown)=>({status,data})
const missing = reply(404,{detail:'未找到。'})
const unsupported = reply(405,{detail:'请求方式无效'})
const invalid = reply(400,{error:'角色字段无效或关联项不可用'})
const listFields = ['id','name','description','avatar','avatar_url','default_standing_image_url','visual_actions',
  'visual_action_groups','costumes','default_costume_id','spine_asset','spine_assets','model_scenes','live2d','signature',
  'creator_id','is_owner','ai_talk_entity_id','visual_preference','default_visual_action_id','affection','trust',
  'attachment','possessive','created_at','updated_at']
type Context = {db:DatabaseSync;owner:number;source:string;url:URL;stamp:string;method:string}

function list({db,owner,source,url}:Context) {
  const count = Number(db.prepare('SELECT count(*) AS n FROM characters_character WHERE creator_id=?').get(owner)!.n)
  return servicePage(url,count,(limit,offset)=>{
    if (url.searchParams.get('view')==='roster') return db.prepare('SELECT id,name,description,avatar FROM characters_character '+
      'WHERE creator_id=? ORDER BY created_at DESC,id DESC LIMIT ? OFFSET ?').all(owner,limit,offset)
      .map(({avatar,...data})=>({...data,avatar_url:media(source,avatar)}))
    return ownedSummaries(db,owner,source).results.slice(offset,offset+limit).map(item=>{
      const row:Record<string,unknown> = detail(db,owner,source,item).character
      return Object.fromEntries(listFields.map(key=>[key,row[key]]))
    })
  })
}

function search({db,owner,url,source}:Context) {
  const query = url.searchParams.get('q') ?? ''
  const columns = ['name','description','signature','personality','background','appearance']
  const filter = columns.map(key=>'instr(lower(c.'+key+'),lower(?))').join(' OR ')
  const rows = db.prepare('SELECT c.id,c.name,c.description,c.avatar,c.signature,c.personality,c.background,c.appearance,'+
    'c.creator_id,u.username AS creator_name,c.created_at FROM characters_character c JOIN users_user u ON u.id=c.creator_id '+
    'WHERE c.creator_id=? AND ('+filter+') ORDER BY c.created_at DESC LIMIT 50').all(owner,...columns.map(()=>query))
  return reply(200,rows.map(row=>({...row,avatar:media(source,row.avatar),created_at:shanghaiTime(row.created_at)})))
}

function statistics({db,owner}:Context) {
  return reply(200,db.prepare('SELECT count(*) AS total_characters,count(ai_talk_entity_id) AS characters_with_ai,'+
    'count(tts_config_id) AS characters_with_tts,count(stt_config_id) AS characters_with_stt,'+
    'count(vision_ai_entity_id) AS characters_with_vision FROM characters_character WHERE creator_id=?').get(owner))
}

function outfit(ctx:Context,id:number,key:string,spine:boolean) {
  const {db,source,stamp} = ctx
  let rows = costumes(db,id,source)
  if (spine && !key && !rows.length) {
    ensureCostume(db,id,stamp)
    rows = costumes(db,id,source)
  }
  return key ? rows.find(row=>row.costume_id===key.trim().toLowerCase()) : rows.find(row=>row.is_default) ?? rows[0]
}

function assets(ctx:Context,id:number,tail:string) {
  const {db,source,url,method,stamp} = ctx
  const match = /^(?:costumes\/([\w-]+)\/)?(activate|spine-asset|spine-assets)?(?:\/([\w-]+))?\/?$/.exec(tail)
  if (!match) return missing
  const [,key,action,layout] = match
  const chosen = outfit(ctx,id,key ?? url.searchParams.get('costume_id') ?? '',method==='GET' && !!action)
  if (!chosen) return missing
  if (action==='activate' && key && method==='POST') {
    if (!chosen.enabled) return invalid
    db.prepare('UPDATE characters_costume SET is_default=0 WHERE character_id=? AND is_default=1 AND id<>?').run(id,chosen.id)
    db.prepare('UPDATE characters_costume SET is_default=1,updated_at=? WHERE character_id=? AND id=?').run(stamp,id,chosen.id)
    return reply(200,outfit(ctx,id,key,false))
  }
  if (method!=='GET') return unsupported
  if (!action) return reply(200,chosen)
  if (action==='spine-assets' && !layout) return reply(200,chosen.spine_assets)
  return spineAsset(chosen.spine_assets,layout ?? url.searchParams.get('layout'))
}

function spineAsset(assets:ReturnType<typeof costumes>[number]['spine_assets'],requested:string|null) {
  if (requested && !['standee','memory-lobby'].includes(requested)) return invalid
  const selected = assets.find(item=>item.layout===(requested || 'standee')) ?? (!requested ? assets[0] : undefined)
  return selected ? reply(200,selected) : reply(404,{error:'角色尚未配置 Spine 资源'})
}

function readOne({db,owner,source}:Context,id:number) {
  const item = ownedSummaries(db,owner,source).results.find(row=>row.id===id)
  return item ? detail(db,owner,source,item).character : undefined
}

function mutate(ctx:Context,id:number|undefined,body:unknown,projection:boolean) {
  if (projection && (!body || typeof body!=='object' || Object.keys(body).join()!=='ai_talk_entity_id'
    || !('ai_talk_entity_id' in body) || !body.ai_talk_entity_id)) return invalid
  const key = writeCharacter(ctx.db,ctx.owner,ctx.stamp,id,body)
  if (!key) return invalid
  if (projection) return reply(200,{id:key,ai_talk_entity_id:(body as {ai_talk_entity_id:number}).ai_talk_entity_id})
  return reply(id ? 200 : 201,readOne(ctx,key))
}

function resource(ctx:Context,id:number,tail:string,body:unknown,projection:boolean) {
  const {db,owner,method} = ctx
  if (!tail && method==='DELETE') return reply(deleteCharacter(db,owner,id),null)
  if (!db.prepare('SELECT id FROM characters_character WHERE creator_id=? AND id=?').get(owner,id)) return missing
  if (tail==='duplicate/' && method==='POST') {
    const created=duplicateCharacter(db,owner,id,ctx.stamp,body)
    return created ? reply(201,readOne(ctx,created)) : invalid
  }
  if (!tail && (method==='PATCH' || method==='PUT')) return mutate(ctx,id,body,projection)
  if (!tail && method==='GET') return reply(200,readOne(ctx,id))
  return visualResource(ctx,id,tail,body)
}

function visualResource(ctx:Context,id:number,tail:string,body:unknown) {
  const {db,source,stamp,method} = ctx
  if (tail==='stickers/' && method==='GET') return reply(200,stickers(db,id,source,ctx.url.searchParams))
  if (tail==='visual-action-groups/' && method==='GET') {
    ensureGroups(db,id,stamp)
    return reply(200,readOne(ctx,id)?.visual_action_groups)
  }
  const group = /^visual-action-groups\/([1-9]\d*)\/$/.exec(tail)?.[1]
  if (group && method==='PATCH') {
    const status = patchGroup(db,id,group,stamp,body)
    if (status!==200) return status===404 ? missing : invalid
    return reply(200,readOne(ctx,id)?.visual_action_groups.find(item=>String(item.id)===group))
  }
  if (tail==='visual-actions/' && method==='GET') return reply(200,readOne(ctx,id)?.visual_actions)
  if (tail==='costumes/' && method==='GET') return reply(200,costumes(db,id,source))
  if (/^(?:costumes\/[\w-]+\/(?:activate\/|spine-assets\/(?:[\w-]+\/)?)?|spine-assets\/(?:[\w-]+\/)?|spine-asset\/)$/.test(tail))
    return assets(ctx,id,tail)
  return unsupported
}

export function characterDirectory(store:IdentityStore,token:string,method:string,path:string,body:unknown,projection:boolean) {
  const url = new URL(path,store.source)
  return store.authenticated(token,(db,owner,now)=>{
    if (['worlds','world_id','world_ids','origin_world','origin_world_id'].some(key=>url.searchParams.has(key)))
      return reply(400,{detail:'角色接口不再接受世界参数'})
    const ctx = {db,owner,source:store.source,url,method,stamp:new Date(now).toISOString().replace('T',' ').replace('Z','000')}
    if (url.pathname==='/api/characters/' && method==='POST') return mutate(ctx,undefined,body,false)
    if (url.pathname==='/api/characters/' && method==='GET') return list(ctx)
    if (url.pathname==='/api/characters/search/' && method==='GET') return search(ctx)
    if (url.pathname==='/api/characters/statistics/' && method==='GET') return statistics(ctx)
    const match = /^\/api\/characters\/([1-9]\d*)\/(.*)$/.exec(url.pathname)
    return match && Number.isSafeInteger(Number(match[1])) ? resource(ctx,Number(match[1]),match[2]!,body,projection) : missing
  }) ?? reply(401,{error:'请先登录'})
}
