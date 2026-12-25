import { shanghaiTime } from '../accounts/index.ts'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { media } from './character-summary.ts'

type Row = Record<string,SQLOutputValue>
const json = (value:unknown)=>JSON.parse(String(value))
const relative = (url:string|null)=>url ? new URL(url).pathname : null
const dates = (row:Row)=>({created_at:shanghaiTime(row.created_at),updated_at:shanghaiTime(row.updated_at)})

export function costumes(db:DatabaseSync,id:number,source:string) {
  const textures = db.prepare('SELECT id,page_name,file,created_at,updated_at FROM characters_spine_texture WHERE asset_id=? ORDER BY id')
  const assets = db.prepare('SELECT id,costume_id,skeleton_file,atlas_file,runtime_version,default_skin,idle_animation,layout,'+
    'scale,offset_x,offset_y,enabled,metadata,created_at,updated_at FROM characters_spine_asset WHERE costume_id=? ORDER BY layout,id')
  return db.prepare('SELECT id,character_id,costume_id,name,description,avatar,is_default,enabled,sort_order,metadata,created_at,updated_at '+
    'FROM characters_costume WHERE character_id=? ORDER BY sort_order,id').all(id).map(row=>{
    const avatar = media(source,row.avatar)
    const spine_assets = assets.all(row.id!).map(asset=>{
      const skeleton_file = media(source,asset.skeleton_file),atlas_file = media(source,asset.atlas_file)
      return {...asset,...dates(asset),layout:asset.layout,character_id:id,costume_key:row.costume_id,enabled:!!asset.enabled,
        skeleton_file,atlas_file,skeleton_url:relative(skeleton_file),atlas_url:relative(atlas_file),metadata:json(asset.metadata),
        textures:textures.all(asset.id!).map(texture=>{
          const file = media(source,texture.file)
          return {...texture,...dates(texture),file,file_url:relative(file)}
        })}
    })
    return {...row,...dates(row),id:Number(row.id),costume_id:String(row.costume_id),enabled:!!row.enabled,is_default:!!row.is_default,
      avatar,avatar_url:avatar,metadata:json(row.metadata),spine_assets}
  })
}

function spine(row:Row,key:string) {
  const spine_variants = json(row.spine_variants), spine_sync_animations = json(row.spine_sync_animations)
  const variants = spine_variants?.[key]
  const spine = row.spine_animation ? {animation:row.spine_animation,track:row.spine_track,loop:!!row.spine_loop,
    mix_ms:row.spine_mix_ms,sync:spine_sync_animations ?? [],reset_to_idle:!!row.spine_reset_to_idle}
    : variants?.standee || variants?.['memory-lobby'] || null
  return {spine,spine_variants,spine_sync_animations,spine_loop:!!row.spine_loop,spine_reset_to_idle:!!row.spine_reset_to_idle,
    has_spine:!!row.spine_animation || Object.keys(spine_variants ?? {}).length>0}
}

function actions(db:DatabaseSync,id:number,source:string,key:string) {
  const frames = db.prepare('SELECT id,action_id,file,frame_index,duration_ms,created_at,updated_at FROM characters_visual_action_frame '+
    'WHERE action_id=? ORDER BY frame_index,id')
  return db.prepare('SELECT id,character_id,name,intent,aliases,description,static_image,dynamic_preview,dynamic_fps,dynamic_loop,'+
    'spine_animation,spine_track,spine_loop,spine_mix_ms,spine_sync_animations,spine_reset_to_idle,spine_variants,metadata,priority,'+
    'enabled,created_at,updated_at FROM characters_visual_action WHERE character_id=? ORDER BY priority,id').all(id).map(row=>{
    const static_image = media(source,row.static_image), dynamic_preview = media(source,row.dynamic_preview)
    const dynamic_frames = frames.all(row.id!).map(frame=>{
      const file = media(source,frame.file)
      return {...frame,...dates(frame),file,file_url:file}
    })
    return {...row,...dates(row),...spine(row,key),id:Number(row.id),aliases:json(row.aliases),metadata:json(row.metadata),
      static_image,static_image_url:static_image,dynamic_preview,dynamic_preview_url:dynamic_preview,dynamic_frames,
      enabled:!!row.enabled,dynamic_loop:!!row.dynamic_loop,is_custom_action:!row.intent,has_static:!!static_image,
      has_dynamic:!!dynamic_preview || dynamic_frames.length>0}
  })
}

function groups(db:DatabaseSync,id:number,visuals:ReturnType<typeof actions>) {
  const lookup = new Map(visuals.map(a=>[a.id,a]))
  const items = db.prepare('SELECT id,group_id,action_id,weight,priority,enabled,created_at,updated_at '+
    'FROM characters_visual_action_group_item WHERE group_id=? ORDER BY priority,id')
  return db.prepare('SELECT id,character_id,name,trigger,selection_mode,cooldown_ms,metadata,priority,enabled,created_at,updated_at '+
    "FROM characters_visual_action_group WHERE character_id=? AND trigger IN ('idle','click','slow_walk','drag') ORDER BY priority,id")
    .all(id).map(group=>({...group,id:Number(group.id),...dates(group),metadata:json(group.metadata),enabled:!!group.enabled,
      items:items.all(group.id!).flatMap(({action_id,...item})=>{
        const action = lookup.get(Number(action_id))
        return action ? [{...item,...dates(item),enabled:!!item.enabled,action}] : []
      })}))
}

export function characterVisuals(db:DatabaseSync,id:number,source:string,row:Row) {
  const outfits = costumes(db,id,source).filter(outfit=>outfit.enabled)
  const selected = outfits.find(item=>item.is_default) ?? outfits[0]
  const spine_assets = selected?.spine_assets.filter(asset=>asset.enabled) ?? []
  const spine_asset = spine_assets.find(asset=>asset.layout==='standee') ?? spine_assets.find(asset=>asset.layout==='memory-lobby') ?? null
  const visual_actions = actions(db,id,source,selected?.costume_id ?? 'default')
  const action = visual_actions.find(item=>item.enabled && item.id===row.default_visual_action_id) ?? visual_actions.find(item=>item.enabled)
  const dynamic = action?.dynamic_preview ?? action?.dynamic_frames[0]?.file
  const image = row.visual_preference==='dynamic' ? dynamic ?? action?.static_image : action?.static_image ?? dynamic
  return {costumes:outfits,default_costume_id:selected?.costume_id ?? null,spine_assets,spine_asset,visual_actions,
    visual_action_groups:groups(db,id,visual_actions),default_standing_image_url:image ?? null}
}
