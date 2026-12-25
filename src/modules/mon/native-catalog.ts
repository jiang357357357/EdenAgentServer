import { modelSummaries } from './model-directory.ts'
import { aiVendors } from './provider-metadata.ts'
import { speechProfile } from './native-speech.ts'
import { recognitionProfile } from './native-stt.ts'
import type { DatabaseSync, SQLOutputValue } from 'node:sqlite'
import type { JsonValue } from '@eden/api'
import { MonClient, MonHttpError, type MonCredentials } from '@eden/integrations'
import { ownedSummaries, readCharacters, selectedCharacterId } from '../characters/index.ts'
import { accountProfile, setCurrentCharacter, accountKey, shanghaiTime, type Account, type IdentityStore } from '../accounts/index.ts'
import { z } from 'zod'
import { sharedBank } from '../memories/index.ts'
import { mailRequest } from '../external-mail/index.ts'
import { localGateway } from '../external-service/index.ts'

const choice = z.union([z.number().int().positive().safe(), z.string().regex(/^[1-9]\d*$/).transform(Number).pipe(z.number().int().safe())])

const entityColumns = 'id,ai_name,ai_model,vendor,status,is_multimodal,is_choice_default,is_vision_default,default_params,updated_at'
const roleColumns = 'id,name,agent_alias,ai_talk_entity_id,vision_ai_entity_id,tts_config_id,stt_config_id'
const asJson = (value: unknown): JsonValue => JSON.parse(JSON.stringify(value))

const levels = ['off','minimal','low','medium','high','xhigh','max']
function publicParams(params:Record<string,unknown>) {
  const result:Record<string,unknown> = {}
  if (Number.isInteger(params.context_window) && Number(params.context_window)>0) result.context_window=params.context_window
  if (typeof params.reasoning_effort==='string' && levels.includes(params.reasoning_effort)) result.reasoning_effort=params.reasoning_effort
  if (typeof params.thinking_enabled==='boolean') result.thinking_enabled=params.thinking_enabled
  const thinking = z.object({type:z.enum(['enabled','disabled'])}).safeParse(params.thinking)
  if (thinking.success) result.thinking=thinking.data
  const supported = params.reasoning_levels
  if (Array.isArray(supported) && supported.every(level=>levels.includes(level)))
    result.reasoning_levels=levels.filter(level=>supported.includes(level))
  return result
}

function entity(row: Record<string, SQLOutputValue>, detail = false) {
  const raw = JSON.parse(String(row.default_params ?? '{}'))
  const params = raw && typeof raw==='object' && !Array.isArray(raw) ? raw : {}
  const visible = publicParams(params)
  const level = String(params.thinking_level ?? '').toLowerCase()
  if (!['deepseek','xiaomi'].includes(String(row.vendor).toLowerCase())) delete params.max_tokens
  if (level && !('thinking_enabled' in params)) params.thinking_enabled = level !== 'off'
  if (params.thinking_enabled && !('reasoning_effort' in params) && ['low','medium','high'].includes(level))
    params.reasoning_effort = level
  delete params.thinking_level
  return { ...row, vendor:String(row.vendor), is_multimodal: !!row.is_multimodal, is_choice_default: !!row.is_choice_default,
    is_vision_default: !!row.is_vision_default, updated_at: shanghaiTime(row.updated_at),
    default_params: detail ? params : Object.keys(visible).length ? visible : undefined }
}

function readRole(db: DatabaseSync, owner: number, id: string, catalog: boolean) {
  const key = id === 'current' ? selectedCharacterId(db,owner,'current') : id
  const role = db.prepare('SELECT ' + roleColumns + ' FROM characters_character WHERE creator_id=? AND id=?').get(owner,key ?? null)
  if (!role) throw new MonHttpError(404)
  const {agent_alias,...character} = role
  const result = {id:role.id, name:String(agent_alias ?? '').trim() || role.name, character}
  if (!catalog) return asJson(result)
  const settings = db.prepare('SELECT default_model FROM user_agent_settings WHERE user_id=?').get(owner)
  const entities = db.prepare('SELECT ' + entityColumns + ' FROM ai_ai_entity WHERE user_id=? ORDER BY last_activity DESC LIMIT 10001')
    .all(owner).map(row => entity(row))
  const vendors = {...Object.fromEntries(entities.map(item => [String(item.vendor),{name:item.vendor,icon:item.vendor,models:[]}])),...aiVendors}
  return asJson({...result,model_catalog:{settings:{default_model:settings?.default_model},vendors,entities}})
}

export function characterProjection(store:IdentityStore,token:string,key:string,catalog:boolean) {
  try {
    const data = store.authenticated(token,(db,id)=>readRole(db,id,key,catalog))
    return data===undefined ? {status:401,data:{error:'请先登录'}} : {status:200,data}
  } catch (error) {
    if (error instanceof MonHttpError && error.status===404) return {status:404,data:{detail:'未找到。'}}
    throw error
  }
}

/** Only the in-process binding path can read a selected model credential. No new public data endpoint. */
export class NativeCatalog extends MonClient {
  constructor(private readonly store: IdentityStore, private readonly owner: Account, private readonly credential: string,
    private readonly lease?: MonCredentials) {
    super(owner.coreBaseUrl,credential,lease)
  }

  speechProfile(configId:string|number,signal:AbortSignal) {
    return this.authorized((db,owner)=>speechProfile(db,owner,configId),signal)
  }

  recognitionProfile(id:number|undefined,signal:AbortSignal) {
    return this.authorized((db,owner)=>recognitionProfile(db,owner,id),signal)
  }

  private async authorized<T>(work: (db: DatabaseSync,id: number,token:string) => T, signal?: AbortSignal) {
    signal?.throwIfAborted()
    const run = (token:string) => this.store.authenticated(token,(db,id) => {
      if (this.owner.key !== accountKey(this.store.source,String(id))) throw new MonHttpError(403)
      return work(db,id,token)
    })
    const token = this.lease ? await this.lease.token(signal) : this.credential
    signal?.throwIfAborted()
    let result = run(token)
    if (result === undefined && this.lease) {
      const renewed = await this.lease.token(signal,token)
      signal?.throwIfAborted()
      result = run(renewed)
    }
    if (result === undefined) throw new MonHttpError(401)
    return result
  }

  protected override async request(method:string, endpoint:string, body?:JsonValue|FormData, signal?:AbortSignal,
    timeoutMs=30000, projection?:'model'|'model-catalog'): Promise<JsonValue> {
    const url = new URL(endpoint,this.store.source)
    const device = url.pathname==='/api/devices/mobile/relay-settings/' ||
      /^\/api\/(?:devices\/(?:qq_bot|esp32)|agent\/devices\/esp32)\//.test(url.pathname)
    const mail = /^\/api\/agent\/external-email\/(?:send|status)\/$/.test(url.pathname)
    if (url.origin !== new URL(this.store.source).origin || projection || body instanceof FormData || (!device && !mail))
      return super.request(method,endpoint,body,signal,timeoutMs,projection)
    // Renew only before dispatch. A delivery result must never trigger a second send.
    const token = await this.authorized((_db,_id,value)=>value,signal)
    signal?.throwIfAborted()
    const gateway = localGateway(this.store)
    if (device && !gateway) throw new MonHttpError(503,endpoint)
    try {
      const result = mail
        ? await mailRequest(this.store,token,method,url.pathname,body,undefined,this.owner.userId)
        : await gateway!(token,method,url,body ?? {})
      if (result.status >= 400) throw new MonHttpError(result.status,endpoint,result.data)
      return result.status === 204 ? null : asJson(result.data)
    } catch (error) {
      if (error instanceof z.ZodError) throw new MonHttpError(400,endpoint)
      throw error
    }
  }

  override async get(endpoint: string, signal?: AbortSignal, projection?: 'model'|'model-catalog') {
    if (!projection && endpoint === '/api/users/me/profile/')
      return this.authorized((db,id)=>asJson(accountProfile(db,id)),signal)
    // MonClient.getCollection passes paths relative to its base URL.
    if (/^\/?api\/ai\/entities\/$/.test(endpoint))
      return this.authorized((db,owner)=>asJson(modelSummaries(db,owner)),signal)
    const assistant = /^\/?api\/agent\/characters\/(?:(current|default|[1-9]\d*)\/|\?summary=(1|true|yes))?$/.exec(endpoint)
    if (assistant && !projection) return this.authorized((db,id)=>{
      const data = assistant[2] ? ownedSummaries(db,id,this.store.source) : readCharacters(db,id,this.store.source,assistant[1] ?? '')
      if (!data) throw new MonHttpError(404)
      return asJson(data)
    },signal)
    if (projection) {
      const role = /^\/api\/agent\/characters\/(current|[1-9]\d*)\/$/.exec(endpoint)
      if (role) return this.authorized((db,id) => readRole(db,id,role[1]!,projection === 'model-catalog'),signal)
      const model = /^\/api\/ai\/entities\/([1-9]\d*)\/$/.exec(endpoint)
      if (model && projection === 'model') return this.authorized((db,id) => {
        const row = db.prepare('SELECT ' + entityColumns + ',api_key,api_endpoint FROM ai_ai_entity WHERE id=? AND user_id=?').get(model[1]!,id)
        if (!row) throw new MonHttpError(404)
        return asJson(entity(row,true))
      },signal)
    }
    return super.get(endpoint,signal,projection)
  }

  override async characterMemory(character: number, body: JsonValue, signal: AbortSignal, assertCurrent: () => void) {
    const id = choice.parse(character)
    return this.authorized((db,owner) => {
      assertCurrent()
      return sharedBank(db,owner,id,body)
    },signal)
  }

  override async post(endpoint: string, body: JsonValue, signal?: AbortSignal, timeoutMs = 30000) {
    const match = /^\/api\/memories\/bank\/([1-9]\d*)\/$/.exec(endpoint)
    if (!match) return super.post(endpoint,body,signal,timeoutMs)
    const character = choice.parse(match[1])
    return this.authorized((db,owner) => sharedBank(db,owner,character,body),signal)
  }

  override async patch(endpoint: string, body: JsonValue, signal?: AbortSignal, projection?: 'model') {
    if (!projection && endpoint === '/api/agent/settings/my/') {
      const duty = z.object({current_character:choice}).strict().safeParse(body)
      if (duty.success) return this.authorized((db,owner) => {
        const result = setCurrentCharacter(db,owner,duty.data.current_character)
        if (result.status !== 200) throw new MonHttpError(result.status)
        return asJson(result.data)
      },signal)
    }
    const role = /^\/api\/characters\/([1-9]\d*)\/$/.exec(endpoint)
    if (!projection || (!role && endpoint !== '/api/agent/settings/my/')) return super.patch(endpoint,body,signal,projection)
    const parsed = role ? z.object({ai_talk_entity_id:choice}).strict().safeParse(body)
      : z.object({default_model:choice}).strict().safeParse(body)
    if (!parsed.success) throw new MonHttpError(400)
    const model = 'default_model' in parsed.data ? parsed.data.default_model : parsed.data.ai_talk_entity_id
    return this.authorized((db,owner) => {
      if (!db.prepare("SELECT id FROM ai_ai_entity WHERE user_id=? AND id=? AND status='active'").get(owner,model))
        throw new MonHttpError(400)
      const now = new Date().toISOString().replace('T',' ').replace('Z','000')
      if (role) {
        const write = db.prepare('UPDATE characters_character SET ai_talk_entity_id=?,updated_at=? WHERE creator_id=? AND id=?')
          .run(model,now,owner,role[1]!)
        if (!write.changes) throw new MonHttpError(404)
        return {id:Number(role[1]),ai_talk_entity_id:model}
      }
      const write = db.prepare('UPDATE user_agent_settings SET default_model=?,updated_at=? WHERE user_id=?')
        .run(String(model),now,owner)
      if (!write.changes) throw new MonHttpError(404)
      return {default_model:String(model)}
    },signal)
  }
}
