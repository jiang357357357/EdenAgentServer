import { stageCharacterImage,type IdentityStore } from '../accounts/index.ts'
import { writeCharacter } from './character-write.ts'
import { detail } from './character-detail.ts'
import { ownedSummaries } from './character-summary.ts'

const invalid={status:400,data:{error:'角色表单或头像无效'}}
const denied={status:401,data:{error:'请先登录'}}
const missing={status:404,data:{detail:'未找到。'}}
const numeric=/(_id|_limit|_merge_count)$|^(affection|trust|attachment|possessive)$/

function fields(form:FormData) {
  const result:Record<string,unknown>=Object.create(null)
  for (const [key,value] of form.entries()) {
    if (key==='avatar') continue
    if (typeof value!=='string'||Object.hasOwn(result,key)) return
    if (numeric.test(key)) result[key]=!value || value==='null' ? null : Number(value)
    else result[key]=value
  }
  return result
}

export async function characterForm(store:IdentityStore,token:string,method:string,path:string,read:()=>Promise<FormData>) {
  const match=/^\/api\/characters\/(?:([1-9]\d*)\/(save\/)?)?$/.exec(path)
  if (!match || !(match[1]&&!match[2] ? ['PUT','PATCH'].includes(method) : method==='POST')) return {status:405,data:{}}
  const id=match[1] ? Number(match[1]) : undefined
  const user=store.authenticated(token,(db,owner)=>!id || db.prepare('SELECT id FROM characters_character WHERE creator_id=? AND id=?')
    .get(owner,id) ? owner : null)
  if (!user) return user===null ? missing : denied
  const form=await read()
  const input=fields(form)
  const avatar=form.get('avatar')
  if (!input || form.getAll('avatar').length>1) return invalid
  if (avatar!==null && !(avatar instanceof Blob)) return invalid
  if (avatar && !store.mediaRoot) return {status:503,data:{error:'媒体目录未配置'}}
  return commitForm(store,token,user,id,input,avatar)
}

async function commitForm(store:IdentityStore,token:string,user:number,id:number|undefined,input:unknown,avatar:Blob|null) {
  const image=avatar ? await stageCharacterImage(store.mediaRoot!,avatar).catch(()=>undefined) : undefined
  if (avatar&&!image) return invalid
  let committed=false
  try {
    const result=store.authenticated(token,(db,owner,now)=>{
      if (owner!==user) return denied
      if (id && !db.prepare('SELECT id FROM characters_character WHERE creator_id=? AND id=?').get(owner,id)) return missing
      const stamp=new Date(now).toISOString().replace('T',' ').replace('Z','000')
      const key=writeCharacter(db,owner,stamp,id,input)
      if (!key) return invalid
      if (image) db.prepare('UPDATE characters_character SET avatar=?,updated_at=? WHERE creator_id=? AND id=?')
        .run(image.relative,stamp,owner,key)
      const row=ownedSummaries(db,owner,store.source).results.find(item=>item.id===key)!
      return {status:id ? 200 : 201,data:detail(db,owner,store.source,row).character}
    }) ?? denied
    committed=result.status<300
    return result
  } finally { if (!committed) await image?.discard() }
}
