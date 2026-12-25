import type { DatabaseSync } from 'node:sqlite'

export const visible = "character_id=? AND owner_scope='character' AND scope='character' AND status='active' AND (expires_at IS NULL OR expires_at>?)"
export interface SharedRow {
  id:number; title:string; content:string; kind:string; is_core:number; memory_type:string; updated_at:string
  importance:number; confidence:number; last_accessed_at:string|null; observed_at:string|null; created_at:string; recall_count:number
}
const halves = new Map([['fact',365],['preference',180],['relationship',365],['event',30],['plan',7]])

function terms(input: string) {
  const normalized = input.normalize('NFKC').toLowerCase()
  const result: string[] = normalized.match(/[a-z0-9_]+/g) ?? []
  for (const [part] of normalized.matchAll(/[\u3400-\u9fff]+/g)) {
    if (part.length === 1) result.push(part)
    for (let i=1;i<part.length;i++) result.push(part.slice(i-1,i+1))
  }
  return result
}

function weight(row: SharedRow, now: number) {
  const date = row.last_accessed_at ?? row.observed_at ?? row.created_at
  const days = Math.max(0,(now-Date.parse(date.replace(' ','T')+'Z'))/86400000)
  const temporal = 2 ** (-days/(halves.get(row.kind) ?? 180))
  const frequency = Math.log2(1+Math.min(row.recall_count,31))/5
  return (0.5+0.2*row.importance+0.15*row.confidence+0.15*temporal)*(1+0.1*frequency)
}

function pool(db: DatabaseSync, character: number, stamp: string, query: string[]) {
  const base = 'SELECT * FROM memory_memo WHERE ' + visible
  const result = new Map<number,SharedRow>()
  function add(sql:string, params:string[]) {
    const rows = db.prepare(sql).all(character,stamp,...params) as unknown as SharedRow[]
    for (const row of rows) result.set(row.id,row)
  }
  add(base + ' ORDER BY updated_at DESC LIMIT 80',[])
  const condition = query.map(() => '(instr(lower(title),?) OR instr(lower(content),?))').join(' OR ')
  add(base+' AND ('+condition+') ORDER BY updated_at DESC LIMIT 400',query.flatMap(word=>[word,word]))
  return [...result.values()]
}

export function ranked(db: DatabaseSync, character: number, stamp: string, text: string, limit: number) {
  const query = [...new Set(terms(text))].slice(0,48)
  if (!query.length) return []
  const singles = query.filter(t=>/^[\u3400-\u9fff]$/.test(t))
  const frequency = new Map<string,number>()
  const docs = pool(db,character,stamp,query).map(row=>{
    const input = row.title+' '+row.content
    const counts = new Map<string,number>()
    for (const word of terms(input)) counts.set(word,(counts.get(word) ?? 0)+1)
    for (const word of singles) if (input.includes(word)) counts.set(word,input.split(word).length-1)
    for (const key of counts.keys()) frequency.set(key,(frequency.get(key) ?? 0)+1)
    return {row,counts,length:[...counts.values()].reduce((a,b)=>a+b,0)}
  })
  const average = docs.reduce((n,d)=>n+d.length,0)/docs.length || 1
  const now = Date.parse(stamp.replace(' ','T')+'Z')
  const scores = docs.map(({row,counts,length})=>{
    let score = 0
    for (const term of query) {
      const count = counts.get(term)
      if (!count) continue
      const df = frequency.get(term)!
      const idf = Math.log(1+(docs.length-df+0.5)/(df+0.5))
      score += idf*count*2.2/(count+1.2*(0.25+0.75*length/average))
    }
    return {row,score:score*weight(row,now)}
  })
  return scores.filter(item=>item.score>0).sort((a,b)=>b.score-a.score || b.row.id-a.row.id)
    .slice(0,limit).map(item=>item.row)
}
