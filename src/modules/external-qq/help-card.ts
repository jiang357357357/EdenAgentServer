import { lstat, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { cardStyle,escape } from './cards.ts'
import type { Bot } from './ownership.ts'
export type Section={title:string;entries:{name:string;description:string;usage:string[]}[]}

async function avatar(root:string|undefined,name:string) {
  if (!root||!/^characters\/avatars\/[^/\\:]+\.(png|jpe?g|webp)$/i.test(name)) return
  const file=join(await realpath(root),name)
  const info=await lstat(file)
  if (!info.isFile()||info.nlink!==1||info.size>12*1024*1024||await realpath(file)!==file) return
  const mask=Buffer.from('<svg width="112" height="112"><circle cx="56" cy="56" r="56"/></svg>')
  const { default: sharp } = await import('sharp')
  return sharp(file,{limitInputPixels:24000000}).rotate().resize(112,112)
    .composite([{input:mask,blend:'dest-in'}]).png().toBuffer()
}

export async function renderHelp(bot:Bot,root:string|undefined,title:string,group:boolean,sections:Section[],hint:string) {
  const {accent_color:accent,background_color:start,background_color_end:end,hero_color:ink,layout}=cardStyle(bot)
  const name=Array.from(String(bot.assistant_character_name||bot.character_name||bot.qq_nickname||bot.bot_name||'EDEN')
    .replace(/\s+/g,' ')).slice(0,12).join('')
  const photo=await avatar(root,String(bot.bound_avatar??'')).catch(()=>undefined)
  const label=(x:number,y:number,size:number,value:string,color=ink,bold=false)=>
    `<text x="${x}" y="${y}" font-size="${size}" fill="${color}" font-weight="${bold?700:400}">${escape(value)}</text>`
  const row=layout==='compact'?60:70
  let y=210
  const blocks=sections.map(({title,entries})=>{
    const h=98+entries.length*row
    const top=y
    y+=h+22
    return `<g transform="translate(40 ${top})">
      <rect width="820" height="${h}" rx="32" fill="${start}"/>
      <rect width="820" height="${h}" rx="32" fill="${accent}" fill-opacity=".045" stroke="${accent}" stroke-opacity=".15"/>
      <rect x="38" y="32" width="8" height="30" rx="4" fill="${accent}"/>
      ${label(62,59,30,title,accent,true)}
      ${entries.map((item,i)=>{
        const baseline=78+i*row+row/2+11
        return label(40,baseline,34,'/'+item.name,ink,true)+label(332,baseline,31,item.description)+
          (i?`<path d="M40 ${78+i*row}h740" stroke="${ink}" stroke-opacity=".1"/>`:'')
      }).join('')}
    </g>`
  }).join('')
  const h=y+92
  const svg=`<svg xmlns="http://www.w3.org/2000/svg" width="900" height="${h}" font-family="Microsoft YaHei, Noto Sans CJK SC, sans-serif">
    <defs><linearGradient id="bg" x2=".6" y2="1"><stop stop-color="${start}"/><stop offset="1" stop-color="${end}"/></linearGradient></defs>
    <rect width="900" height="${h}" fill="url(#bg)"/>
    <circle cx="112" cy="108" r="62" fill="${accent}" fill-opacity=".15"/>
    ${photo?'':label(87,126,50,Array.from(name)[0]||'Q',accent,true)}
    ${label(206,103,52,title,ink,true)}
    ${label(208,153,28,name+'   ·   '+(group?'群聊':'私聊'),accent)}
    <g fill="none" stroke="${accent}" stroke-width="5" stroke-linejoin="round" stroke-linecap="round">
      <path d="M707 92l122-42-36 112-32-39-23 19 4-34zM742 108l87-58-68 73" fill="${accent}" fill-opacity=".1"/>
      <path d="M715 141q-26 43-64 12t-48 14" stroke-dasharray="5 12" opacity=".5"/>
      <path d="M675 57v24m-12-12h24m142 74v16m-8-8h16"/>
    </g>
    ${blocks}
    ${label(60,y+46,27,hint)}
  </svg>`
  const { default: sharp } = await import('sharp')
  const image=sharp(Buffer.from(svg))
  if (photo) image.composite([{input:photo,left:56,top:52}])
  return (await image.png().toBuffer()).toString('base64')
}
