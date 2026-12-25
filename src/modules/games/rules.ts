import { randomInt } from 'node:crypto'
import { z } from 'zod'
import catalog from './catalog.json' with { type: 'json' }

export { catalog }
export type Actor={character_id:number;character_name:string}
type Dict=Record<string,unknown>
const choices=['rock','paper','scissors'] as const
const labels={rock:'石头',paper:'布',scissors:'剪刀'}
const beats={rock:'scissors',paper:'rock',scissors:'paper'}
const pick=<T>(items:readonly T[])=>items[randomInt(items.length)]!
const integer=z.union([z.number(),z.string().regex(/^-?\d+$/).transform(Number)]).pipe(z.number().int().safe())
const target=integer.pipe(z.number().positive())
const dice=z.object({sides:integer.pipe(z.number().min(2).max(100)).default(6),
  count:integer.pipe(z.number().min(1).max(10)).default(1),modifier:integer.pipe(z.number().min(-100).max(100)).default(0)})
const cards=z.array(z.object({name:z.string().optional(),meaning:z.string().optional()}).passthrough())
const stateInput=z.object({round:z.number().int().nonnegative().default(0),history:z.array(z.unknown()).default([]),
  score:z.record(z.string(),z.number().int().nonnegative()).optional(),target_rounds:target.optional()}).passthrough()

export class GameError extends Error {
  constructor(readonly status:number,message:string) { super(message) }
}
export function definition(id:string) {
  const game=catalog.find(item=>item.id===id)
  if (!game) throw new GameError(404,'未知游戏')
  return game
}
export function initialState(id:string,metadata:Dict) {
  if (id==='fate_card') {
    if (metadata.cards!=null) cards.parse(metadata.cards)
    return {draw_count:0,history:[]}
  }
  if (id==='dice') return {round:0,history:[]}
  return {round:0,history:[],score:{},target_rounds:target.parse(metadata.target_rounds??1)}
}

function draw(actors:Actor[],metadata:Dict,payload:Dict,old:Dict) {
  const deck=cards.parse(metadata.cards??[])
  const card=pick(deck.length?deck:cards.parse(definition('fate_card').metadata.cards))
  const draw_count=Number(old.draw_count??0)+1
  const result={draw_count,question:z.string().trim().parse(payload.question??''),card}
  const replies=actors.map(actor=>({...actor,content:actor.character_name+pick(['看着牌面：','把牌翻过来：是'])+
    (card.name??'未知')+'。'+(card.meaning??'')}))
  const history=z.array(z.unknown()).parse(old.history??[])
  return {result,replies,finished:true,state:{...old,draw_count,history:[...history,result]}}
}

function roll(owner:number,actors:Actor[],payload:Dict,old:Dict) {
  const {sides,count,modifier}=dice.parse(payload)
  const state=stateInput.parse(old)
  const points=(bonus:number)=>{
    const values=Array.from({length:count},()=>randomInt(1,sides+1))
    return {values,modifier:bonus,total:values.reduce((sum,n)=>sum+n,bonus)}
  }
  const rolls=[{actor:'user:'+owner,actor_type:'user',user_id:owner,...points(modifier)},
    ...actors.map(a=>({...a,actor:'character:'+a.character_id,actor_type:'character',...points(0)}))]
  const best=Math.max(...rolls.map(row=>row.total))
  const winners=rolls.filter(row=>row.total===best)
  const round=state.round+1
  const result={round,sides,count,rolls,winners,winner_type:winners.length>1?'draw':winners[0]!.actor_type}
  const replies=actors.map((a,i)=>{
    const won=rolls[i+1]!.total===best && result.winner_type==='character'
    const lines=won?['看了一眼骰子：这一轮归我。','把点数推到你面前：运气站在我这边。']
      :rolls[0]!.total===best?['笑着摇头：你的点数更高。','把骰子递回来：不错，这局你赢。']
      :['停顿了一下：这个点数很接近。','看向桌面：这轮像是平手。']
    return {...a,content:a.character_name+pick(lines)}
  })
  return {result,replies,finished:true,state:{...state,round,history:[...state.history,result]}}
}

function play(owner:number,actors:Actor[],payload:Dict,old:Dict) {
  const choice=z.enum(choices).parse(String(payload.choice??'').trim().toLowerCase())
  const state=stateInput.parse(old)
  const user='user:'+owner
  const throws:Record<string,typeof choice>={[user]:choice}
  const score={...state.score}
  const outcomes=actors.map(actor=>{
    const key='character:'+actor.character_id
    const opponent=pick(choices)
    throws[key]=opponent
    const winner=choice===opponent?'draw':beats[choice]===opponent?'user':'character'
    if (winner!=='draw') {
      const point=winner==='user'?user:key
      score[point]=(score[point]??0)+1
    }
    return {...actor,user_choice:choice,character_choice:opponent,winner}
  })
  const round=state.round+1
  const result={round,throws,labels:Object.fromEntries(Object.entries(throws).map(([k,v])=>[k,labels[v]])),outcomes,score}
  const replies=actors.map((a,i)=>{
    const winner=outcomes[i]!.winner
    const lines=winner==='user'?['看着结果笑了笑：这局算你赢。','摊开手：好吧，这次你判断得更快。']
      :winner==='character'?['轻轻挑眉：这一局我拿下了。','晃了晃手：看来我运气不错。']
      :['点点头：平局，再来一次也行。','收回手：我们想到一块去了。']
    return {...a,content:a.character_name+pick(lines)}
  })
  return {result,replies,finished:round>=(state.target_rounds??1),state:{...state,round,score,history:[...state.history,result]}}
}

export function applyAction(id:string,owner:number,actors:Actor[],payload:Dict,old:Dict,metadata:Dict) {
  definition(id)
  if (id==='dice') return roll(owner,actors,payload,old)
  if (id==='fate_card') return draw(actors,metadata,payload,old)
  return play(owner,actors,payload,old)
}
