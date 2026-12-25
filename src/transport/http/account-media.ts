import { lstat, realpath, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { ServerConfig } from '../../bootstrap/config.ts'
import { readSpeechAsset } from '../../modules/mon/index.ts'

export const mediaPrefix = '/internal/account-media/'
const types = new Map(Object.entries({ png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg',
  gif:'image/gif', webp:'image/webp', avif:'image/avif', apng:'image/apng' }))

function mediaType(file: string) {
  if (/^characters\/live2d\/.+\.zip$/i.test(file)) return 'application/zip'
  if (/^characters\/spine\/.+\.(skel|json|atlas)$/i.test(file)) return 'application/octet-stream'
  return types.get(path.extname(file).slice(1).toLowerCase())
}

function owned(db: DatabaseSync, owner: number, file: string, source: string) {
  if (file.startsWith('characters/live2d/')) {
    return !!db.prepare('SELECT 1 FROM characters_character WHERE creator_id=? AND live2d=? LIMIT 1').get(owner,file)
  }
  if (file.startsWith('characters/spine/')) {
    return !!db.prepare('SELECT 1 FROM characters_character c JOIN characters_costume k ON k.character_id=c.id ' +
      'JOIN characters_spine_asset a ON a.costume_id=k.id WHERE c.creator_id=? AND ' +
      '(a.skeleton_file=? OR a.atlas_file=? OR EXISTS ' +
      '(SELECT 1 FROM characters_spine_texture t WHERE t.asset_id=a.id AND t.file=?)) LIMIT 1')
      .get(owner,file,file,file)
  }
  if (file.startsWith('uploads/avatars/') || file.startsWith('uploads/backgrounds/')) {
    const field = file.startsWith('uploads/avatars/') ? 'avatar_url' : 'background_image_url'
    const row = db.prepare('SELECT ' + field + ' AS url FROM user_preferences_userpreference WHERE user_id=?').get(owner)
    if (!row?.url) return false
    const url = new URL(String(row.url), source)
    return url.origin === new URL(source).origin && decodeURIComponent(url.pathname) === '/media/' + file
  }
  return !!db.prepare(`SELECT 1 FROM characters_character c WHERE c.creator_id=? AND (
    c.avatar=? OR EXISTS (SELECT 1 FROM characters_costume t WHERE t.character_id=c.id AND t.avatar=?)
    OR EXISTS (SELECT 1 FROM characters_sticker s WHERE s.character_id=c.id AND s.image=?)
    OR EXISTS (SELECT 1 FROM characters_visual_action a WHERE a.character_id=c.id AND
      (a.static_image=? OR a.dynamic_preview=? OR EXISTS (
        SELECT 1 FROM characters_visual_action_frame f WHERE f.action_id=a.id AND f.file=?)))) LIMIT 1`)
    .get(owner,file,file,file,file,file,file)
}

function validPath(file: string, parts: string[]) {
  return file.length <= 1024 && !/[\\:\x00-\x1f]/.test(file) &&
    parts.every(part => part !== '' && part !== '.' && part !== '..')
}

async function checkedMedia(root: string, parts: string[], limit: number) {
  const target = path.join(await realpath(root),...parts)
  const stat = await lstat(target)
  if (!stat.isFile() || stat.size > limit || await realpath(target) !== target) return
  return { target, size:stat.size }
}

async function serveSpeech(store:NonNullable<ServerConfig['identityStore']>,req:IncomingMessage,res:ServerResponse,file:string) {
  const asset=await readSpeechAsset(store,String(req.headers['x-eden-core-token'] ?? ''),file)
  if (!asset) { res.writeHead(404).end(); return }
  res.writeHead(200,{'Content-Type':asset.mime,'Content-Length':asset.bytes.length})
    .end(req.method==='HEAD'?undefined:asset.bytes)
}

export async function accountMedia(config: ServerConfig, req: IncomingMessage, res: ServerResponse) {
  res.setHeader('Cache-Control','private, no-store')
  res.setHeader('X-Content-Type-Options','nosniff')
  const reject = (status: number) => { res.writeHead(status).end() }
  if (!['GET','HEAD'].includes(String(req.method))) return reject(405)
  const store = config.identityStore
  if (config.origin !== 'mon') return reject(404)
  if (!store?.mediaRoot) {
    res.setHeader('X-Eden-Identity','unbound')
    return reject(404)
  }
  if (req.headers['x-eden-account-source'] !== new URL(store.source).href) return reject(403)
  try {
    const file = decodeURIComponent(req.url!.slice(mediaPrefix.length).split('?')[0]!)
    if (file.startsWith('tts/cache/')) return await serveSpeech(store,req,res,file)
    const type = mediaType(file)
    const parts = file.split('/')
    if (!type || !validPath(file,parts)) return reject(400)
    const allowed = store.authenticated(String(req.headers['x-eden-core-token'] ?? ''),
      (db,owner) => owned(db,owner,file,store.source))
    if (!allowed) return reject(allowed === undefined ? 401 : 404)
    const media = await checkedMedia(store.mediaRoot,parts,(type === 'application/zip' ? 128 : 32)*1024*1024)
    if (!media) return reject(404)
    await sendMedia(req,res,media,type)
  } catch { reject(404) }
}

async function sendMedia(req:IncomingMessage,res:ServerResponse,media:{target:string;size:number},type:string) {
  const body = req.method === 'HEAD' ? undefined : await readFile(media.target)
  res.writeHead(200,{'Content-Type':type,'Content-Length':body?.length ?? media.size}).end(body)
}
