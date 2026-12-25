import type { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import dependencies from './delete-rules.json' with { type: 'json' }
import { writeCharacter } from './character-write.ts'

const duplicate=z.object({name:z.string().trim().min(1)})
const fields='description,signature,personality,social_relations,background,appearance,system_prompt,'+
  'ai_talk_entity_id,ai_memory_entity_id,tts_config_id,stt_config_id,vision_ai_entity_id,'+
  'short_term_memory_limit,short_term_memory_merge_count,long_term_memory_limit,long_term_memory_merge_count,conversation_history_limit'

export function duplicateCharacter(db:DatabaseSync,owner:number,id:number,stamp:string,input:unknown) {
  const parsed=duplicate.safeParse(input)
  if (!parsed.success) return
  const source=db.prepare('SELECT '+fields+',background_context FROM characters_character WHERE creator_id=? AND id=?').get(owner,id)
  if (!source) return
  const {background_context,...copy}=source
  const created=writeCharacter(db,owner,stamp,undefined,{...copy,name:parsed.data.name})
  if (created) db.prepare('UPDATE characters_character SET background_context=? WHERE id=? AND creator_id=?')
    .run(background_context??'{}',created,owner)
  return created
}

type Rule={table:string;column:string;cascade:boolean}
const rules:Record<string,Rule[]>=dependencies

// All identifiers come from the generated ORM snapshot. Only the root ID is bound at runtime.
function collect(table:string,where:string,ancestors:string[]=[]):string[] {
  if (ancestors.includes(table)) throw Error('角色级联规则存在循环')
  const result:string[]=[]
  for (const child of rules[table]??[]) {
    const match=`"${child.column}" IN (SELECT id FROM "${table}" WHERE ${where})`
    if (child.cascade) result.push(...collect(child.table,match,[...ancestors,table]))
    else result.push(`UPDATE "${child.table}" SET "${child.column}"=NULL WHERE ${match}`)
  }
  result.push(`DELETE FROM "${table}" WHERE ${where}`)
  return result
}
const statements=collect('characters_character','id=?')

export function deleteCharacter(db:DatabaseSync,owner:number,id:number) {
  const role=db.prepare('SELECT creator_id FROM characters_character WHERE id=?').get(id)
  if (!role) return 404
  if (role.creator_id!==owner && !db.prepare('SELECT id FROM users_user WHERE id=? AND is_superuser=1').get(owner)) return 403
  // Match the original DM cleanup before its nullable character reference is cleared.
  const dm="thread_type='dm' AND dm_character_id=?"
  db.prepare('DELETE FROM narrative_thread_characters WHERE thread_id IN (SELECT id FROM narrative_thread WHERE '+dm+')').run(id)
  db.prepare('DELETE FROM narrative_thread WHERE '+dm).run(id)
  for (const sql of statements) db.prepare(sql).run(id)
  return 204
}
