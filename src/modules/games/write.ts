import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { Games } from './history.ts'
import { applyAction, definition, GameError, initialState } from './rules.ts'

export const id=z.union([z.number(),z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(z.number().int().positive().safe())
const dict=z.record(z.string(),z.unknown())
const createInput=z.object({game_id:z.string().trim().min(1).max(80),agent_session_id:id.optional(),
  participant_character_ids:z.array(id).nonempty().optional(),mode:z.enum(['dm','group']).optional(),
  title:z.string().trim().max(120).default(''),metadata:dict.default({})})
const actionInput=z.object({actor_character_id:id.nullish(),action:z.string().trim().min(1).max(80).default('play'),
  payload:dict.default({})})
const finishInput=z.object({reason:z.string().trim().max(120).optional()})

function participants({db,owner}:Games,agent:number|undefined,requested:number[]) {
  if (!agent) return requested
  const row=db.prepare(`SELECT character_id FROM Agent_session_map WHERE id=? AND user_id=? AND status='active'
    AND json_type(session_payload,'$.environment.selfAwakeUserId') IS NULL
    AND json_extract(session_payload,'$.environment.sessionPurpose') IS NOT 'self_awake'`).get(agent,owner)
  if (!row) throw new GameError(404,'智能体会话不存在')
  const all=db.prepare('SELECT character_id,enabled FROM Agent_session_participant WHERE session_map_id=? ORDER BY position,id').all(agent)
  const members=all.filter(m=>m.enabled&&m.character_id).map(m=>Number(m.character_id))
  if (!all.length && row.character_id) members.push(Number(row.character_id))
  if (requested.some(key=>!members.includes(key))) throw new GameError(403,'角色未参与当前会话')
  return requested.length?requested:members
}

export function create(games:Games,body:unknown,stamp:string) {
  const input=createInput.parse(body)
  const game=definition(input.game_id)
  const ids=participants(games,input.agent_session_id,[...new Set(input.participant_character_ids)])
  const mode=input.mode??(ids.length===1?'dm':'group')
  if (ids.length<game.min_players || ids.length>game.max_players || (mode==='dm'&&ids.length!==1))
    throw new GameError(400,'参与角色数量不符合游戏模式')
  const {db,owner}=games
  const lookup=db.prepare('SELECT name FROM characters_character WHERE creator_id=? AND id=?')
  const characters=ids.map(key=>{
    const role=lookup.get(owner,key)
    if (!role) throw new GameError(403,'参与角色不属于当前账号')
    return {id:key,name:String(role.name)}
  })
  const state=initialState(game.id,input.metadata)
  const saved=db.prepare(`INSERT INTO story_game_session(uuid,user_id,agent_session_id,primary_character_id,
    game_id,title,mode,status,current_turn,state,result,metadata,started_at,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,'playing',0,?,'{}',?,?,?,?)`).run(randomUUID().replaceAll('-',''),owner,input.agent_session_id??null,
    ids[0]!,game.id,input.title||game.name,mode,JSON.stringify(state),JSON.stringify(input.metadata),stamp,stamp,stamp)
  const key=Number(saved.lastInsertRowid)
  const add=db.prepare(`INSERT INTO story_game_participant(session_id,actor_type,user_id,character_id,role,display_name,
    "order",state,metadata,created_at) VALUES(?,?,?,?,'player',?,?,'{}','{}',?)`)
  add.run(key,'user',owner,null,'你',0,stamp)
  characters.forEach((role,index)=>add.run(key,'character',null,role.id,role.name,index+1,stamp))
  return games.detail(key)
}

export function submit(games:Games,key:number,body:unknown,stamp:string) {
  const {db,owner}=games
  const session=games.session(key)
  if (!['playing','created'].includes(String(session.status))) throw new GameError(400,'当前游戏会话已经结束')
  const input=actionInput.parse(body)
  const actor=input.actor_character_id
  const actors=db.prepare(`SELECT p.character_id,p.display_name,c.name FROM story_game_participant p
    LEFT JOIN characters_character c ON p.character_id=c.id AND c.creator_id=?
    WHERE p.session_id=? AND p.actor_type='character' AND p.role='player' AND p.character_id IS NOT NULL
    ORDER BY p."order",p.id`).all(owner,key).map(row=>{
      if (row.name==null) throw new GameError(403,'参与角色已不可用')
      return {character_id:Number(row.character_id),character_name:String(row.display_name||row.name)}
    })
  if (actor && !actors.some(a=>a.character_id===actor)) throw new GameError(400,'该角色未参与游戏')
  const next=applyAction(String(session.game_id),owner,actors,input.payload,JSON.parse(String(session.state)),JSON.parse(String(session.metadata)))
  const index=Number(session.current_turn)+1
  const result=JSON.stringify(next.result)
  db.prepare(`INSERT INTO story_game_turn(session_id,turn_index,actor_type,actor_user_id,actor_character_id,action,
    payload,result,character_reply,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)`).run(key,index,actor?'character':'user',
    actor?null:owner,actor??null,input.action,JSON.stringify(input.payload),result,JSON.stringify(next.replies),stamp)
  db.prepare(`UPDATE story_game_session SET current_turn=?,state=?,result=?,status=?,finished_at=?,updated_at=?
    WHERE id=? AND user_id=?`).run(index,JSON.stringify(next.state),result,next.finished?'finished':'playing',
    next.finished?stamp:null,stamp,key,owner)
  const saved=games.detail(key)
  return {session:saved,turn:saved.latest_turn}
}

export function finish(games:Games,key:number,body:unknown,stamp:string) {
  const session=games.session(key)
  const reason=finishInput.parse(body).reason||'user_finish'
  if (session.status!=='finished'&&session.status!=='cancelled') {
    const result={...JSON.parse(String(session.result)),finished_reason:reason}
    games.db.prepare("UPDATE story_game_session SET status='finished',finished_at=?,updated_at=?,result=? WHERE id=? AND user_id=?")
      .run(stamp,stamp,JSON.stringify(result),key,games.owner)
  }
  return games.detail(key)
}
