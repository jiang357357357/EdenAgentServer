import { shanghaiTime } from '../accounts/index.ts'
import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import { media } from './character-summary.ts'

const defaults = new Map([
  ['idle',{name:'待机动作组',priority:0}],['click',{name:'点击动作组',priority:10}],
  ['slow_walk',{name:'慢走动作组',priority:20}],['drag',{name:'拖动动作组',priority:30}],
])
const integer = z.number().int().min(-2147483648).max(2147483647)
const itemSchema = z.object({action_id:z.number().int().positive().safe(),priority:integer.optional(),
  enabled:z.boolean().default(true),weight:integer.min(1).default(100)}).strict()
const groupSchema = z.object({
  name:z.string().trim().min(1).max(64),priority:integer,trigger:z.string(),
  selection_mode:z.enum(['weighted_random','first','sequence']),cooldown_ms:integer.min(0),
  enabled:z.boolean(),metadata:z.record(z.string(),z.unknown()),items:z.array(itemSchema),
}).partial().strict()

export function ensureGroups(db:DatabaseSync,id:number,stamp:string) {
  const insert = db.prepare('INSERT INTO characters_visual_action_group(character_id,name,trigger,selection_mode,cooldown_ms,'+
    "metadata,priority,enabled,created_at,updated_at) VALUES(?,?,?,'weighted_random',0,'{}',?,1,?,?) "+
    'ON CONFLICT(character_id,trigger) DO NOTHING')
  const reset = db.prepare('UPDATE characters_visual_action_group SET name=?,priority=?,cooldown_ms=0,updated_at=? '+
    'WHERE character_id=? AND trigger=? AND (name<>? OR priority<>? OR cooldown_ms<>0)')
  for (const [trigger,{name,priority}] of defaults) {
    const created = insert.run(id,name,trigger,priority,stamp,stamp)
    if (!created.changes) reset.run(name,priority,stamp,id,trigger,name,priority)
    else if (trigger==='idle') db.prepare('INSERT INTO characters_visual_action_group_item(group_id,action_id,weight,priority,enabled,created_at,updated_at) '+
      "SELECT ?,id,100,0,1,?,? FROM characters_visual_action WHERE character_id=? AND enabled=1 ORDER BY (intent='idle') DESC,priority,id LIMIT 1")
      .run(created.lastInsertRowid,stamp,stamp,id)
  }
}

function validItems(db:DatabaseSync,id:number,items:z.infer<typeof itemSchema>[]) {
  const ids = new Set(items.map(item=>item.action_id))
  if (ids.size!==items.length) return false
  const owned = db.prepare('SELECT id FROM characters_visual_action WHERE character_id=? AND id=?')
  return items.every(item=>owned.get(id,item.action_id))
}

export function patchGroup(db:DatabaseSync,id:number,group:string,stamp:string,body:unknown) {
  const row = db.prepare('SELECT trigger FROM characters_visual_action_group WHERE id=? AND character_id=?').get(group,id)
  if (!row) return 404
  const preset = defaults.get(String(row.trigger))
  const parsed = groupSchema.safeParse(body)
  if (!preset || !parsed.success) return 400
  const data = parsed.data
  if (data.trigger!==undefined && data.trigger!==row.trigger) return 400
  if (data.items && !validItems(db,id,data.items)) return 400
  db.prepare('UPDATE characters_visual_action_group SET name=?,priority=?,selection_mode=coalesce(?,selection_mode),'+
    'cooldown_ms=coalesce(?,cooldown_ms),enabled=coalesce(?,enabled),metadata=coalesce(?,metadata),updated_at=? WHERE id=? AND character_id=?')
    .run(preset.name,preset.priority,data.selection_mode ?? null,data.cooldown_ms ?? null,
      data.enabled===undefined ? null : Number(data.enabled),data.metadata ? JSON.stringify(data.metadata) : null,stamp,group,id)
  if (data.items) {
    db.prepare('DELETE FROM characters_visual_action_group_item WHERE group_id=?').run(group)
    const insert = db.prepare('INSERT INTO characters_visual_action_group_item(group_id,action_id,weight,priority,enabled,created_at,updated_at) '+
      'VALUES(?,?,?,?,?,?,?)')
    data.items.forEach((item,i)=>insert.run(group,item.action_id,item.weight,item.priority ?? i,Number(item.enabled),stamp,stamp))
  }
  return 200
}

export function stickers(db:DatabaseSync,id:number,source:string,params:URLSearchParams) {
  const enabled = ['1','true','yes'].includes(params.get('enabled')?.toLowerCase() ?? '')
  const term = params.get('q')?.trim() ?? ''
  return db.prepare('SELECT id,character_id,name,aliases,description,emotion,intent,image,metadata,priority,enabled,created_at,updated_at '+
    'FROM characters_sticker WHERE character_id=? AND (?=0 OR enabled=1) AND (instr(lower(name),lower(?)) OR '+
    'instr(lower(description),lower(?)) OR instr(lower(emotion),lower(?)) OR instr(lower(intent),lower(?))) ORDER BY priority,id')
    .all(id,Number(enabled),term,term,term,term).map(row=>{
      const image = media(source,row.image)
      return {...row,image,image_url:image,metadata:JSON.parse(String(row.metadata)),aliases:JSON.parse(String(row.aliases)),
        enabled:!!row.enabled,created_at:shanghaiTime(row.created_at),updated_at:shanghaiTime(row.updated_at)}
    })
}
