import { type IdentityStore, servicePage, shanghaiTime } from '../accounts/index.ts'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'

const axes = ['affection','trust','attachment','possessive'] as const
type Scores = Record<typeof axes[number],number>
type Row = Record<string,SQLOutputValue>
const score = z.number().min(-1).max(1)
const manual = z.object({affection:score,trust:score,attachment:score,possessive:score}).partial().strict()
const language = z.object({affection_delta:score,trust_delta:score,attachment_delta:score,possessive_delta:score,
  alpha:z.number().min(0).max(1)}).partial().strict()
const behavior = z.object({daily_consistency:z.boolean(),response_rate:z.number().min(0).max(1),
  last_seen_days:z.number().int().nonnegative(),others_interaction:z.boolean()}).partial().strict()
const reply = (status:number,data:unknown)=>({status,data})
const invalid = reply(400,{error:'情感配置参数无效'})
const missing = reply(404,{detail:'未找到。'})
const columns = 'p.id,p.character_id,c.name AS character_name,p.affection,p.trust,p.attachment,p.possessive,'+
  'p.total_interactions,p.last_interaction_at,p.updated_at,p.created_at'
const join = ' FROM favorability_emotion_profile p JOIN characters_character c ON c.id=p.character_id'
const level = (v:number)=>v<=-0.6?'very_low':v<=-0.2?'low':v<=0.2?'neutral':v<=0.6?'high':'very_high'
const stamp = (ms:number)=>new Date(ms).toISOString().replace('T',' ').replace('Z','000')

function serialize(row:Row,compact=false) {
  const {created_at,last_interaction_at,updated_at,...fields} = row
  const summary = {...fields,updated_at:shanghaiTime(updated_at),last_interaction_at:last_interaction_at ? shanghaiTime(last_interaction_at) : null}
  if (compact) return summary
  const levels = Object.fromEntries(axes.map(key=>[key+'_level',level(Number(row[key]))]))
  const values = Object.fromEntries(axes.map(key=>[key,Number(Number(row[key]).toFixed(4))]))
  return {...summary,...levels,created_at:shanghaiTime(created_at),emotion_summary:{
    ...values,total_interactions:row.total_interactions,last_interaction_at:last_interaction_at ? String(last_interaction_at).replace(' ','T')+'Z' : null,
  }}
}

function rules(scores:Scores,data:z.infer<typeof behavior>) {
  if (data.daily_consistency) {scores.affection+=0.05; scores.trust+=0.03}
  const rate = data.response_rate ?? 0
  if (rate>0.8) scores.trust+=0.05
  else if (rate<0.3) scores.trust-=0.05
  const days = data.last_seen_days ?? 0
  if (days>7) scores.attachment-=Math.min(0.2,(days-7)*0.01)
  if (data.others_interaction) {scores.possessive+=0.05; scores.affection-=0.03}
}

function conflicts(scores:Scores,last:unknown,now:number) {
  const days = last ? Math.floor((now-Date.parse(shanghaiTime(last)))/86400000) : 0
  if (scores.attachment>0.6 && scores.affection<0.2) {scores.trust-=0.1; scores.affection-=0.05}
  if (scores.possessive>0.6 && days>2) scores.affection-=0.1
  if (scores.affection>0.6 && days>3) {scores.affection-=0.05; scores.trust-=0.03}
}

function adjustment(action:string,body:unknown) {
  switch (action) {
    case 'manual_adjust': {
      const values = manual.parse(body)
      if (!Object.keys(values).length) return undefined
      return (scores:Scores)=>Object.assign(scores,values)
    }
    case 'update_by_language': {
      const values = language.parse(body)
      if (!Object.keys(values).some(key=>key.endsWith('_delta'))) return undefined
      return (scores:Scores)=>{
        for (const key of axes) scores[key]+=(values[(key+'_delta') as keyof typeof values] ?? 0)*(values.alpha || 0.7)
      }
    }
    case 'update_by_behavior': {
      const values = behavior.parse(body)
      return (scores:Scores)=>rules(scores,values)
    }
    case 'check_conflicts': return conflicts
    default: return undefined
  }
}

function profile(db:DatabaseSync,id:number,action:string,body:unknown,now:number,status=200) {
  const change = adjustment(action,body)
  if (action && action!=='record_interaction' && !change) return invalid
  const time = stamp(now)
  const get = db.prepare('SELECT '+columns+join+' WHERE p.character_id=?')
  let row = get.get(id)
  if (!row) {
    if (action==='check_conflicts') return missing
    db.prepare('INSERT INTO favorability_emotion_profile(character_id,affection,trust,attachment,possessive,total_interactions,created_at,updated_at) '+
      'VALUES(?,0,0,0,0,0,?,?)').run(id,time,time)
    row = get.get(id)!
  }
  if (action==='record_interaction')
    db.prepare('UPDATE favorability_emotion_profile SET total_interactions=total_interactions+1,last_interaction_at=? WHERE character_id=?').run(time,id)
  if (change) {
    const scores = Object.fromEntries(axes.map(key=>[key,Number(row![key])])) as Scores
    change(scores,row.last_interaction_at,now)
    if (action!=='check_conflicts' || axes.some(key=>scores[key]!==row![key]))
      db.prepare('UPDATE favorability_emotion_profile SET affection=?,trust=?,attachment=?,possessive=?,updated_at=? WHERE character_id=?')
        .run(...axes.map(key=>Math.min(1,Math.max(-1,scores[key]))),time,id)
  }
  return reply(status,serialize(action ? get.get(id)! : row))
}

function list(db:DatabaseSync,owner:number,staff:boolean,url:URL) {
  const filter = url.searchParams.get('character_id') || null
  const args = [Number(staff),owner,filter,filter]
  const where = join+' WHERE (?=1 OR c.creator_id=?) AND (? IS NULL OR c.id=?)'
  const count = Number(db.prepare('SELECT count(*) AS n'+where).get(...args)!.n)
  return servicePage(url,count,(limit,offset)=>db.prepare('SELECT '+columns+where+' ORDER BY p.updated_at DESC,p.id DESC LIMIT ? OFFSET ?')
    .all(...args,limit,offset).map(row=>serialize(row,true)))
}

function route(db:DatabaseSync,owner:number,now:number,url:URL,method:string,body:unknown) {
  const staff = !!db.prepare('SELECT is_staff FROM users_user WHERE id=?').get(owner)?.is_staff
  if (url.pathname==='/api/favorability/') {
    if (method==='GET') return list(db,owner,staff,url)
    if (method!=='POST') return reply(405,{})
    const data = z.object({character_id:z.coerce.number().int().positive().safe()}).parse(body)
    return byCharacter(db,owner,staff,data.character_id,now,'',body,201)
  }
  const match = /^\/api\/favorability\/([1-9]\d*)\/(?:(manual_adjust|update_by_language|update_by_behavior|check_conflicts|record_interaction)\/)?$/.exec(url.pathname)
  if (!match || !Number.isSafeInteger(Number(match[1]))) return missing
  const id = Number(match[1]), action = match[2] ?? ''
  if (!action && ['PATCH','PUT','DELETE'].includes(method)) return byProfile(db,owner,staff,id,method,body,now)
  if (method!==(action?'POST':'GET')) return reply(405,{})
  return byCharacter(db,owner,staff,id,now,action,body)
}

function byCharacter(db:DatabaseSync,owner:number,staff:boolean,id:number,now:number,action:string,body:unknown,status=200) {
  const row = db.prepare('SELECT creator_id FROM characters_character WHERE id=?').get(id)
  if (!staff && row?.creator_id!==owner) return reply(403,{error:'没有权限操作该角色'})
  if (!row) return missing
  return profile(db,id,action,body,now,status)
}

// Standard update/destroy use the profile PK. Custom actions and retrieve use the character PK.
function byProfile(db:DatabaseSync,owner:number,staff:boolean,id:number,method:string,body:unknown,now:number) {
  const row = db.prepare('SELECT p.character_id'+join+' WHERE p.id=? AND (c.creator_id=? OR ?=1)').get(id,owner,Number(staff))
  if (!row) return missing
  if (method==='DELETE') {
    db.prepare('DELETE FROM favorability_emotion_profile WHERE id=?').run(id)
    return reply(204,null)
  }
  return profile(db,Number(row.character_id),'manual_adjust',body,now)
}

export function favorability(store:IdentityStore,token:string,method:string,path:string,body:unknown) {
  try {
    const url = new URL(path,store.source)
    return store.authenticated(token,(db,owner,now)=>route(db,owner,now,url,method,body)) ?? reply(401,{})
  } catch (error) {
    if (error instanceof z.ZodError) return invalid
    throw error
  }
}
