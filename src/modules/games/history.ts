import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { shanghaiTime } from '../accounts/index.ts'
import { catalog, GameError } from './rules.ts'

type Row=Record<string,SQLOutputValue>
const fields=`SELECT s.id,s.uuid,s.user_id AS user,s.agent_session_id AS agent_session,
 s.primary_character_id AS primary_character,c.name AS primary_character_name,s.game_id,s.title,s.mode,s.status,
 s.current_turn,s.state,s.result,s.metadata,s.created_at,s.updated_at,s.started_at,s.finished_at
 FROM story_game_session s LEFT JOIN characters_character c ON c.id=s.primary_character_id AND c.creator_id=s.user_id
 WHERE s.user_id=?`
const json=new Set(['metadata','state','result','character_reply','payload'])
function serialize(row:Row) {
  const data:Record<string,unknown>={...row}
  for (const [key,value] of Object.entries(row)) {
    if (json.has(key)) data[key]=JSON.parse(String(value))
    if (key.endsWith('_at')&&value!=null) data[key]=shanghaiTime(value)
  }
  return data
}

export class Games {
  constructor(readonly db:DatabaseSync,readonly owner:number) {}

  private expand(row:Row) {
    const id=Number(row.id)
    const participants=this.db.prepare(`SELECT p.id,p.actor_type,p.user_id AS user,u.username AS user_name,
      p.character_id AS character,c.name AS character_name,p.role,p.display_name,p."order",p.state,p.metadata,p.created_at
      FROM story_game_participant p LEFT JOIN users_user u ON u.id=p.user_id AND u.id=?
      LEFT JOIN characters_character c ON c.id=p.character_id AND c.creator_id=?
      WHERE p.session_id=? ORDER BY p."order",p.id`).all(this.owner,this.owner,id).map(serialize)
    const turn=this.db.prepare(`SELECT t.id,t.turn_index,t.actor_type,t.actor_user_id AS actor_user,
      t.actor_character_id AS actor_character,c.name AS actor_character_name,t.action,t.payload,t.result,t.character_reply,t.created_at
      FROM story_game_turn t LEFT JOIN characters_character c ON c.id=t.actor_character_id AND c.creator_id=?
      WHERE t.session_id=? ORDER BY t.turn_index DESC LIMIT 1`).get(this.owner,id)
    const uuid=String(row.uuid).replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/,'$1-$2-$3-$4-$5')
    const game_name=catalog.find(game=>game.id===row.game_id)?.name??row.game_id
    return {...serialize(row),uuid,game_name,participants,latest_turn:turn?serialize(turn):null}
  }

  session(id:number) {
    const row=this.db.prepare(fields+' AND s.id=?').get(this.owner,id)
    if (!row) throw new GameError(404,'游戏会话不存在')
    return row
  }

  detail(id:number) {
    return this.expand(this.session(id))
  }

  list(agent?:number,status?:string) {
    const args:Array<number|string>=[this.owner]
    let sql=fields
    if (agent) {sql+=' AND s.agent_session_id=?';args.push(agent)}
    if (status) {sql+=' AND s.status=?';args.push(status)}
    return this.db.prepare(sql+' ORDER BY s.created_at DESC,s.id DESC').all(...args).map(row=>this.expand(row))
  }

  active(agent?:number) {
    const row=this.db.prepare(fields+` AND s.agent_session_id IS ? AND s.status IN ('created','playing')
      ORDER BY s.created_at DESC,s.id DESC LIMIT 1`).get(this.owner,agent??null)
    return {active:!!row,session:row?this.expand(row):null}
  }
}
