import { lstat, mkdir, readFile, realpath, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { IdentityStore } from '../accounts/index.ts'
import { synthesisProfile, type synthesisInput } from './synthesis-profile.ts'
import type { z } from 'zod'

type Profile=NonNullable<ReturnType<typeof synthesisProfile>>
type Input=z.infer<typeof synthesisInput>
const relative=/^tts\/cache\/([0-9a-f]{2})\/([0-9a-f]{64})\.(wav|mp3|ogg)$/
const types:Record<string,string>={wav:'audio/wav',mp3:'audio/mpeg',ogg:'audio/ogg'}

async function resolveFile(root:string,name:string,create:boolean) {
  const match=relative.exec(name)
  if (!match || !match[2]!.startsWith(match[1]!)) throw Error('音频路径无效')
  if (create) await mkdir(root,{recursive:true})
  let dir=await realpath(root)
  for (const part of ['tts','cache',match[1]!]) {
    dir=path.join(dir,part)
    if (create) await mkdir(dir,{recursive:true,mode:0o700})
    if (!(await lstat(dir)).isDirectory() || await realpath(dir)!==dir) throw Error('无效缓存目录')
  }
  return path.join(dir,path.basename(name))
}

async function check(root:string,name:string,size:number) {
  const file=await resolveFile(root,name,false)
  const stat=await lstat(file)
  if (!stat.isFile()||stat.nlink!==1||size!==stat.size||size>32*1024*1024) throw Error('音频文件无效')
  return file
}

export async function readSpeechAsset(store:IdentityStore,token:string,name:string) {
  const match=relative.exec(name)
  if (!match || !store.mediaRoot) return
  const row=store.authenticated(token,(db,owner)=>db.prepare(
    'SELECT size_bytes FROM tts_synthesis_cache WHERE user_id=? AND cache_key=? AND audio_file=?').get(owner,match[2]!,name))
  if (!row) return
  const file=await check(store.mediaRoot,name,Number(row.size_bytes))
  return {bytes:await readFile(file),mime:types[match[3]!]!}
}

export async function cachedSpeech(store:IdentityStore,profile:Profile,text:string) {
  const row=store.readOnly(db=>db.prepare('SELECT audio_file,audio_format,duration_ms,size_bytes FROM tts_synthesis_cache WHERE user_id=? AND cache_key=?')
    .get(profile.owner,profile.key))
  if (!row) return
  try {
    await check(store.mediaRoot!,String(row.audio_file),Number(row.size_bytes))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code==='ENOENT') return
    throw error
  }
  return {success:true,text,cached:true,cache_key:profile.key,audio_url:'/media/'+row.audio_file,
    audio_format:row.audio_format,duration_ms:row.duration_ms==null?null:Number(row.duration_ms),size_bytes:row.size_bytes}
}

function audioFormat(bytes:Buffer) {
  const tag=bytes.toString('latin1',0,4)
  if (tag==='RIFF' && bytes.toString('latin1',8,12)==='WAVE') return 'wav'
  if (tag==='OggS') return 'ogg'
  if (tag.startsWith('ID3') || bytes[0]===255 && (bytes[1]!&224)===224) return 'mp3'
  throw Error('语音响应格式不可用')
}

export async function saveSpeech(store:IdentityStore,token:string,profile:Profile,input:Input,
  audio:{bytes:Buffer;durationMs:number|null}) {
  const format=audioFormat(audio.bytes)
  const {key,owner,id,fingerprint,textHash,params}=profile
  const name='tts/cache/'+key.slice(0,2)+'/'+key+'.'+format
  const file=await resolveFile(store.mediaRoot!,name,true)
  await writeFile(file,audio.bytes,{flag:'wx',mode:0o600})
  let saved=false
  try {
    const accepted=store.authenticated(token,(db,user,now)=>{
      if (user!==owner || synthesisProfile(db,user,input)?.key!==key) throw Error('语音配置已变更')
      const stamp=new Date(now).toISOString().replace('T',' ').replace('Z','000')
      db.prepare(`INSERT INTO tts_synthesis_cache(user_id,tts_config_id,cache_key,config_fingerprint,text_hash,text_length,
        resolved_params,audio_file,audio_format,duration_ms,size_bytes,created_at,last_accessed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(cache_key) DO UPDATE SET audio_file=excluded.audio_file,audio_format=excluded.audio_format,
        duration_ms=excluded.duration_ms,size_bytes=excluded.size_bytes,last_accessed_at=excluded.last_accessed_at
        WHERE tts_synthesis_cache.user_id=excluded.user_id`)
        .run(user,id,key,fingerprint,textHash,[...input.text].length,JSON.stringify(params),name,format,audio.durationMs,audio.bytes.length,stamp,stamp)
      return true
    })
    if (!accepted) throw Error('登录已失效')
    saved=true
    return {success:true,text:input.text,cached:false,cache_key:key,audio_url:'/media/'+name,
      audio_format:format,duration_ms:audio.durationMs,size_bytes:audio.bytes.length}
  } finally { if (!saved) await unlink(file) }
}
