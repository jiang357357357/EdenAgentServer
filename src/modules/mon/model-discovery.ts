import { z } from 'zod'
import { aiVendors } from './provider-metadata.ts'
import type { IdentityStore } from '../accounts/index.ts'
import catalog from './provider-catalog.json' with {type:'json'}

const route = /^\/api\/ai\/entities\/(supported-models|templates|form-config)\/(?:\?[^#\\\r\n]*)?$/
export const discoveryPath = (path:string)=>route.test(path)
const fields = z.object({vendor:z.string().trim().min(1).max(50),api_key:z.string().trim().max(4096).nullish(),
  api_endpoint:z.string().trim().max(4096).nullish()})
const models = z.array(z.object({id:z.string().max(512).nullish(),name:z.string().max(512).nullish()})).max(10000)

function endpoint(value:string) {
  if (!URL.canParse(value)) return
  const url = new URL(value)
  if (!['https:','http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) return
  url.pathname = url.pathname.replace(/\/+$/,'').replace(/\/(chat\/completions|models)$/,'')+'/models'
  return url
}

async function discover(url:URL,key:string) {
  const response = await fetch(url,{redirect:'error',signal:AbortSignal.timeout(10000),headers:{Authorization:'Bearer '+key}})
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    throw new Error('模型目录不可用')
  }
  const stream = response.body.getReader()
  const chunks:Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const {done,value} = await stream.read()
      if (done) break
      size += value.byteLength
      if (size>2097152) throw new Error('模型目录过大')
      chunks.push(value)
    }
  } finally { await stream.cancel().catch(()=>undefined);stream.releaseLock() }
  const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  return models.parse(result.data ?? result.models ?? result).map(row=>row.id || row.name).filter(Boolean)
}

async function supported(values:z.infer<typeof fields>,desktop:boolean) {
  const {vendor,api_endpoint,api_key} = values
  const recommended = Object.hasOwn(aiVendors,vendor) ? aiVendors[vendor as keyof typeof aiVendors].models : []
  const base = {success:true,vendor,models:recommended,source:'static'}
  if (!api_endpoint || !api_key || vendor==='anthropic') return {status:200,data:base}
  if (!desktop) return {status:405,data:{detail:'仅桌面配置页可以探测服务'}}
  const url = endpoint(api_endpoint)
  if (!url) return {status:400,data:{detail:'服务地址无效'}}
  try {
    const ids = await discover(url,api_key)
    return {status:200,data:ids.length ? {...base,models:ids,source:'remote'} : base}
  } catch { return {status:502,data:{detail:'获取模型列表失败，请检查服务地址及凭据'}} }
}

export async function modelDiscovery(store:IdentityStore,token:string,method:string,path:string,body:unknown,desktop:boolean) {
  if (!store.authenticated(token,(_,owner)=>owner)) return {status:401,data:{detail:'请先登录'}}
  const operation = route.exec(path)![1]
  if (method==='GET' && operation!=='supported-models') {
    const templates = catalog.services.ai.templates.map(({service_type,...rest})=>rest)
    return {status:200,data:{success:true,templates}}
  }
  if (method!=='GET' && !(desktop && method==='POST' && operation==='supported-models'))
    return {status:405,data:{detail:'请求方式无效'}}
  const parsed = fields.safeParse(method==='GET'?{vendor:new URL(path,'http://localhost').searchParams.get('vendor')}:body)
  if (!parsed.success) return {status:400,data:{detail:'请检查供应商参数'}}
  return supported(parsed.data,desktop)
}
