import type { DatabaseSync } from 'node:sqlite'

/** Resolve only within the authenticated owner's roster, including stale preferences. */
export function selectedCharacterId(db: DatabaseSync, owner: number, key: 'current' | 'default') {
  const row = db.prepare(`SELECT c.id FROM characters_character c
    LEFT JOIN user_agent_settings s ON s.user_id=c.creator_id
    WHERE c.creator_id=?
    ORDER BY CASE WHEN ?='current' AND c.id=s.current_character_id THEN 0
                  WHEN c.id=s.default_character_id THEN 1 ELSE 2 END,
             c.created_at DESC,c.id DESC LIMIT 1`).get(owner,key)
  return row ? Number(row.id) : undefined
}

export function ownedMemoryCharacter(db: DatabaseSync, owner: number, character: number) {
  return db.prepare(`SELECT id,name,short_term_memory_limit,long_term_memory_limit
    FROM characters_character WHERE creator_id=? AND id=?`).get(owner, character)
}
