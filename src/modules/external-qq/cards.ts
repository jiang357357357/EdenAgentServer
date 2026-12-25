import { randomUUID } from 'node:crypto'
import { unlink,readFile,writeFile } from 'node:fs/promises'
import { cardFile,cardPath as safe } from './card-media.ts'
import { z } from 'zod'
import { error,find,ok,wrong,serialize,selected,type Bot } from './ownership.ts'
import type { QqContext } from './types.ts'
import { stamp } from '../external-service/index.ts'

const color=z.string().regex(/^#[a-fA-F0-9]{6}$/)
const choice=(values:number[])=>z.coerce.number().refine(v=>values.includes(v))
const style=z.object({layout:z.enum(['classic','compact']),card_width:choice([900,1080,1200]).default(1080),
  card_height:choice([1400,1600,1800,2000]).default(1600),font_size:choice([28,32,36,40]).default(32),
  accent_color:color,background_color:color,background_color_end:color.default('#d6e7df'),hero_color:color,
  image_source:z.enum(['garden','custom','none'])})
const defaults={layout:'classic',accent_color:'#6453a4',background_color:'#fffaf3',hero_color:'#333344',image_source:'none'}
export function cardStyle(bot:Bot) {
  return style.parse({...defaults,...JSON.parse(String(bot.card_style))})
}
export function escape(value:string) {
  return value.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;').replace(/[\x00-\x08\x0b-\x1f]/g,'')
}
export async function render(bot:Bot,text:string,root?:string,raw?:unknown) {
  const v=raw==null?cardStyle(bot):style.parse(raw)
  const {card_width:w,card_height:h,font_size:size}=v
  const hero=v.layout==='compact'?125:300
  const columns=Math.floor((w-120)/size)
  const lines=text.slice(0,16000).split('\n').flatMap(s=>s.match(new RegExp('.{1,'+columns+'}','gu'))??[''])
  const per=Math.floor((h-hero-110)/(size*1.55))
  const pages:string[]=[]
  const path=String(bot.card_hero_image)
  const { default: sharp } = await import('sharp')
  const image=root&&v.image_source==='custom'&&safe.test(path)
    ?await sharp(await readFile(await cardFile(root,path))).resize(w,hero).jpeg().toBuffer():null
  for (let i=0;i<lines.length&&pages.length<12;i+=per) {
    const content=lines.slice(i,i+per).map((s,n)=>`<text x="60" y="${hero+80+n*size*1.55}">${escape(s)}</text>`).join('')
    const svg=`<svg width="${w}" height="${h}" xmlns="http://www.w3.org/2000/svg">
      <defs><linearGradient id="a" x2="0" y2="1"><stop stop-color="${v.background_color}"/><stop offset="1" stop-color="${v.background_color_end}"/></linearGradient></defs>
      <rect width="100%" height="100%" fill="url(#a)"/><rect width="100%" height="${hero}" fill="${v.hero_color}"/>
      <text x="60" y="${hero-45}" font-size="46" fill="white">${escape(String(bot.bot_name))}</text>
      <rect y="${hero}" width="100%" height="8" fill="${v.accent_color}"/><g font-size="${size}" fill="#232633">${content}</g></svg>`
    const page=sharp(Buffer.from(svg))
    if (image) page.composite([{input:image,top:0,left:0}])
    pages.push((await page.jpeg({quality:86}).toBuffer()).toString('base64'))
  }
  return pages
}
function save(ctx:QqContext,bot:Bot,field:'card_style'|'card_hero_image',value:string) {
  const {db,user}=ctx
  db.prepare('UPDATE qq_bot SET '+field+'=?,updated_at=? WHERE id=? AND owner_id=?').run(value,stamp(ctx.now),bot.id,user)
  return ok(serialize(find(db,user,bot.id)!,selected(db,user)))
}
function image(ctx:QqContext,bot:Bot) {
  const root=ctx.mediaRoot,commit=ctx.commit
  if (!root||!commit) return error('未配置媒体目录',503)
  const remove=ctx.method==='DELETE'
  if (!remove&&ctx.method!=='POST') return wrong()
  return async()=>{
    const path=remove?'':'qqbot_cards/'+randomUUID()+'.jpg'
    if (!remove) {
      if (!(ctx.body instanceof File)||ctx.body.size>3145728) return error('图片必须小于 3 MB')
      const { default: sharp } = await import('sharp')
      const input=sharp(Buffer.from(await ctx.body.arrayBuffer()),{limitInputPixels:16000000})
      const meta=await input.metadata().catch(()=>null)
      if (!meta||!['jpeg','png','webp'].includes(meta.format)) return error('图片格式无效')
      const bytes=await input.rotate().resize({width:1600,withoutEnlargement:true}).jpeg().toBuffer().catch(()=>null)
      if (!bytes) return error('图片解码失败')
      await writeFile(await cardFile(root,path,true),bytes,{flag:'wx',mode:0o600})
    }
    const result=commit((db,user)=>user===bot.owner_id&&find(db,user,bot.id)?.card_hero_image===bot.card_hero_image
      ?save({...ctx,db},bot,'card_hero_image',path):error('机器人资料已变更',409))
    const discard=result.status===200?String(bot.card_hero_image):path
    if (safe.test(discard)) await cardFile(root,discard).then(file=>unlink(file)).catch(()=>{})
    return result
  }
}
export function cards(ctx:QqContext,bot:Bot,action:string) {
  if (action==='card-image') return image(ctx,bot)
  if (action==='card-style'&&ctx.method==='PUT') {
    const v=style.parse(ctx.body)
    if (v.image_source==='custom'&&!bot.card_hero_image) return error('请先上传卡片图片')
    return save(ctx,bot,'card_style',JSON.stringify(v))
  }
  if (action!=='card-preview'||ctx.method!=='POST') return wrong()
  const v=z.object({kind:z.enum(['reply','help','tool']),style}).parse(ctx.body)
  return async()=>{
    const pages=await render(bot,{reply:'你好，今天想聊点什么？',tool:'任务进度\n正在查询资料',help:'帮助\n查看可用命令'}[v.kind],ctx.mediaRoot,v.style)
    return ok({image_base64:pages[0],page_count:pages.length})
  }
}
