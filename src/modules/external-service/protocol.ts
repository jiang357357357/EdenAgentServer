import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import { z } from 'zod'

export type RequestContext = {db: DatabaseSync; user: number; now: number; url: URL; method: string; body: unknown}
export type Result = { status: number; data: unknown }
export const reply = (data: unknown, status = 200): Result => ({status,data})
export const failure = (status: number, detail: string) => reply({detail},status)
export const stamp = (ms: number) => new Date(ms).toISOString().replace('T',' ').replace('Z','000')
export const positive = z.union([z.number(),z.string().regex(/^[1-9]\d*$/).transform(Number)]).pipe(z.number().int().positive().safe())

export function present(row:Record<string,SQLOutputValue>, json:string[] = []) {
  return Object.fromEntries(Object.entries(row).map(([key,v])=>{
    if (typeof v !== 'string') return [key,v]
    if (json.includes(key)) return [key,JSON.parse(v) as unknown]
    if (key.endsWith('_at') && /^\d{4}-\d\d-\d\d /.test(v)) return [key,v.replace(' ','T')+'Z']
    return [key,v]
  }))
}

export function page(url: URL,count:number,load:(size:number,offset:number)=>unknown[]) {
  const size = Math.min(100,positive.safeParse(url.searchParams.get('page_size')).data ?? 20)
  const total = Math.max(1,Math.ceil(count/size))
  const requested = url.searchParams.get('page') ?? '1'
  const current = requested==='last' ? total : positive.safeParse(requested).data
  if (!current || current>total) return failure(404,'页码无效。')
  function link(n:number) {
    const target = new URL(url)
    target.searchParams.set('page',String(n))
    return target.href
  }
  return reply({count,page_size:size,current_page:current,total_pages:total,
    next:current<total?link(current+1):null,previous:current>1?link(current-1):null,
    results:load(size,(current-1)*size)})
}
