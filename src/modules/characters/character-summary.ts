import { type IdentityStore, shanghaiTime } from '../accounts/index.ts'
import { selectedCharacterId } from './selection.ts'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'

type Row = Record<string, SQLOutputValue>
export function media(source: string, path: unknown) {
  if (!path) return null
  const parts = String(path).replaceAll('\\','/').split('/')
  if (parts.some(part => part === '..' || part === '.')) return null
  return new URL('/media/' + parts.map(encodeURIComponent).join('/'),source).href
}

function summary(source: string, row: Row, selected: unknown) {
  const {agent_alias,agent_visual_costume_id,agent_visual_layout,created_at,updated_at,
    avatar,static_image,dynamic_preview,ai_talk_entity_name,...character} = row
  const image = character.visual_preference === 'dynamic' ? dynamic_preview || static_image : static_image || dynamic_preview
  return {
    id:row.id, name:String(agent_alias ?? '').trim() || row.name, character_id:row.id,
    is_default:row.id === selected, visual_costume_id:agent_visual_costume_id, visual_layout:agent_visual_layout,
    created_at:shanghaiTime(created_at), updated_at:shanghaiTime(updated_at),
    character:{...character, ...(ai_talk_entity_name == null ? {} : {ai_talk_entity_name}),
      setting_summary:row.personality || row.description || row.signature || '',
      avatar_url:media(source,avatar), default_standing_image_url:media(source,image)},
  }
}

export function ownedSummaries(db: DatabaseSync, owner: number, source: string) {
  const rows = db.prepare(
    'SELECT c.id,c.name,c.description,c.signature,c.personality,c.ai_talk_entity_id,e.ai_name AS ai_talk_entity_name,' +
    'c.avatar,c.visual_preference,c.default_visual_action_id,c.agent_alias,c.agent_visual_costume_id,c.agent_visual_layout,' +
    'c.created_at,c.updated_at,v.static_image,v.dynamic_preview FROM characters_character c ' +
    'LEFT JOIN ai_ai_entity e ON e.id=c.ai_talk_entity_id AND e.user_id=c.creator_id ' +
    'LEFT JOIN characters_visual_action v ON v.id=coalesce(' +
    '(SELECT id FROM characters_visual_action WHERE id=c.default_visual_action_id AND character_id=c.id AND enabled=1),' +
    '(SELECT id FROM characters_visual_action WHERE character_id=c.id AND enabled=1 ORDER BY priority,id LIMIT 1)) ' +
    'WHERE c.creator_id=? ORDER BY c.created_at DESC,c.id DESC').all(owner)
  const selected = selectedCharacterId(db,owner,'default')
  return {count:rows.length,results:rows.map(row => summary(source,row,selected))}
}

export function characterSummary(store: IdentityStore, token: string) {
  return store.authenticated(token,(db,id) => ownedSummaries(db,id,store.source))
}

export function mobileCharacter(store: IdentityStore, owner: string, id: unknown) {
  if (!Number.isSafeInteger(id)) return null
  return store.transaction(db => {
    const row = db.prepare('SELECT id,name FROM characters_character WHERE id=? AND creator_id=?').get(Number(id),owner)
    return row ? { id:row.id, name:row.name, avatar:null } : null
  })
}
