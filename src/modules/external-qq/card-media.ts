import { lstat, mkdir, readFile, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import type { IdentityStore } from '../accounts/index.ts'

export const cardPath=/^qqbot_cards\/[a-fA-F0-9_-]+\.(?:jpg|jpeg|png|webp)$/
export async function cardFile(root:string,name:string,create=false) {
  if (!cardPath.test(name)) throw Error('卡片图片路径无效')
  if (create) await mkdir(root,{recursive:true})
  const base=await realpath(root)
  const directory=join(base,'qqbot_cards')
  if (create) await mkdir(directory,{recursive:true,mode:0o700})
  if (!(await lstat(directory)).isDirectory() || await realpath(directory)!==directory) throw Error('卡片目录无效')
  const file=join(base,name)
  if (!create) {
    const info=await lstat(file)
    if (!info.isFile() || info.nlink!==1 || info.size>12*1024*1024) throw Error('卡片文件无效')
  }
  return file
}

export async function readCard(store:IdentityStore,token:string,name:string) {
  if (!store.mediaRoot || !cardPath.test(name)) return
  const allowed=store.authenticated(token,(db,user)=>db.prepare(
    'SELECT 1 FROM qq_bot WHERE owner_id=? AND card_hero_image=? LIMIT 1').get(user,name))
  if (!allowed) return
  return readFile(await cardFile(store.mediaRoot,name))
}
