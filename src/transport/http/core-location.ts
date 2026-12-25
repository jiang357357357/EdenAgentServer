import type { IncomingMessage, ServerResponse } from 'node:http'
import type { IdentityStore } from '../../modules/accounts/index.ts'
import type { LocationService } from '../../modules/location/index.ts'

function parameters(url:string) {
  const {pathname,searchParams} = new URL(url,'http://localhost')
  const params = Object.fromEntries(searchParams)
  const map = /^\/api\/location\/maps\/(\d{6})\/$/.exec(pathname)
  if (map) return {action:'maps',adcode:map[1]}
  switch (pathname) {
    case '/api/location/status/': return {action:'status'}
    case '/api/location/regions/': return {action:'regions',parent:params.parent || '100000',provinces:[]}
    case '/api/location/search/': {
      const q = params.q?.trim(), raw = params.limit || '20'
      if (!/^[+-]?\d+$/.test(raw.trim())) return {error:'limit 必须是整数'}
      if (!q) return {error:'q 不能为空'}
      return {action:'search',q,limit:Math.min(50,Math.max(1,Number(raw)))}
    }
    case '/api/location/reverse/': return coordinates(params)
    default: return null
  }
}

function coordinates(params:Record<string,string>) {
  const system = (params.coordinate_system || 'wgs84').toLowerCase()
  const latitude = Number(params.latitude), longitude = Number(params.longitude)
  if (!params.latitude?.trim() || !params.longitude?.trim() || Number.isNaN(latitude) || Number.isNaN(longitude))
    return {error:'latitude 和 longitude 必须是有效数字'}
  if (Math.abs(latitude)>90 || Math.abs(longitude)>180) return {error:'坐标超出有效范围'}
  if (!['gcj02','wgs84'].includes(system)) return {error:'coordinate_system 只支持 wgs84 或 gcj02'}
  return {action:'reverse',system,latitude,longitude}
}

export async function coreLocation(service:LocationService | undefined, store:IdentityStore, token:string, req:IncomingMessage, res:ServerResponse) {
  const reply = (status:number, data:unknown)=>res.writeHead(status,{'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(data))
  if (req.method!=='GET') return res.writeHead(405).end()
  if (!store.authenticated(token,()=>true)) return res.writeHead(401).end()
  const query = parameters(req.url!)
  if (!query) return res.writeHead(404).end()
  if (query.error) return reply(400,{detail:query.error})
  if ('parent' in query && !/^\d{6}$/.test(query.parent)) return reply(404,{code:'location_not_found',detail:"'未知地点编码: "+query.parent+"'"})
  try {
    if (!service) throw new Error('Missing location resource')
    const result = await service.direct(query)
    if ('geojson' in result) return res.writeHead(200,{'Content-Type':'application/geo+json','Cache-Control':'no-cache'})
      .end(Buffer.from(result.geojson,'base64'))
    return reply(result.status,result.data)
  } catch {
    const detail = '地点资源不可用'
    return query.action==='status' ? reply(200,{available:false,resourceId:'location-cn',detail})
      : reply(503,{code:'location_resource_unavailable',detail})
  }
}
