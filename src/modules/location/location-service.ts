import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { z } from 'zod'
import { contains, gcj02 } from './geometry.ts'
import { validateMaps } from './validate.ts'

const rootCode = '100000'
const code = z.string().regex(/^[0-9]{6}$/)
const segment = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/).refine(v => !v.includes('..') && !v.endsWith('.'))
const activeSchema = z.object({ version: segment, directory: segment.optional() })
const nodeSchema = z.object({
  adcode: code, name: z.string(), parent: code, level: z.enum(['province','city','district']),
  children: z.array(code), center: z.array(z.number()).min(2).nullish(), searchText: z.string().optional(),
})
type Region = z.infer<typeof nodeSchema>
const requestSchema = z.object({
  resource: z.string().regex(/^[a-f0-9]{64}$/), version: segment,
  query: z.discriminatedUnion('action', [
    z.object({ action: z.literal('status') }),
    z.object({ action: z.literal('regions'), parent: code, provinces: z.array(code) }),
    z.object({ action: z.literal('search'), q: z.string().min(1), limit: z.number().int().min(1).max(50) }),
    z.object({ action: z.literal('maps'), adcode: code }),
    z.object({ action: z.literal('reverse'), latitude: z.number().min(-90).max(90),
      longitude: z.number().min(-180).max(180), system: z.enum(['gcj02','wgs84']) }),
  ]),
})
type Query = z.infer<typeof requestSchema>['query']

async function regular(file: string, directory = false) {
  const info = await lstat(file)
  if (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile())) throw new Error('Invalid location resource')
  return file
}
async function json(file: string) {
  return JSON.parse((await readFile(await regular(file), 'utf8')).replace(/^\uFEFF/, ''))
}

// Core validates the full immutable pack before signing a request. No input path is accepted.
async function load(folder: string, version: string) {
  const {schemaVersion,index,maps,...manifest} = z.object({ version: z.literal(version), resourceId: z.literal('location-cn'),
    schemaVersion:z.literal(1),index:z.literal('regions.json').optional(),
    maps:z.object({directory:z.literal('maps'),extension:z.literal('.geojson')}).strict().optional(),
    coordinateSystem: z.literal('gcj02'), levels: z.array(z.string()), counts: z.object({ regions: z.number() }).passthrough(),
  }).parse(await json(path.join(folder, 'manifest.json')))
  const { nodes } = z.object({ schemaVersion:z.literal(1),root: z.literal(rootCode), nodes: z.record(code, nodeSchema) })
    .parse(await json(path.join(folder, 'regions.json')))
  if (Object.keys(nodes).length !== manifest.counts.regions) throw new Error('Incomplete location index')
  return new Index(folder, nodes, manifest)
}

class Index {
  private validated?: Promise<string[]>
  async direct(input: unknown) {
    const query = requestSchema.shape.query.parse(input)
    this.validated ??= validateMaps(await regular(path.join(this.folder,'maps'),true),this.nodes,this.manifest,id=>this.map(id))
    const provinces = await this.validated
    if (query.action==='regions') query.provinces = provinces
    return this.run(query)
  }
  constructor(readonly folder: string, readonly nodes: Record<string, Region>, readonly manifest: object) {}

  private describe(node: Region) {
    const chain = [node]
    while (chain[0]!.parent !== rootCode) {
      if (chain.length >= 3) throw new Error('Invalid ancestry')
      chain.unshift(this.nodes[chain[0]!.parent]!)
    }
    const name = (level: string) => chain.find(item => item.level === level)?.name ?? null
    return {
      adcode: node.adcode, name: node.name, level: node.level, parent: node.parent,
      hasChildren: !!node.children.length, longitude: node.center?.[0] ?? null, latitude: node.center?.[1] ?? null,
      country: '中国', region: name('province'), city: name('city'), district: name('district'),
      displayName: chain.map(item => item.name).join(' · '),
      path: chain.map(({ adcode, name, level }) => ({ adcode, name, level })),
    }
  }

  private async map(adcode: string) {
    const maps = await regular(path.join(this.folder, 'maps'), true)
    return readFile(await regular(path.join(maps, code.parse(adcode) + '.geojson')))
  }

  async run(q: Query) {
    const ok = (data: object) => ({ status: 200, data })
    const missing = (detail: string, code = 'location_not_found') => ({ status: 404, data: { detail, code } })
    if (q.action === 'status') return ok({ available: true, ...this.manifest })
    if (q.action === 'regions' || q.action === 'maps') {
      const key = q.action === 'regions' ? q.parent : q.adcode
      const map = q.action === 'maps'
      if (key !== rootCode && !this.nodes[key])
        return missing("'未知地点编码: " + key + "'", map ? 'location_map_not_found' : 'location_not_found')
      if (q.action === 'maps') {
        if (key !== rootCode && !this.nodes[key]!.children.length)
          return missing("'地点 " + key + " 没有下级边界图'", 'location_map_not_found')
        return { status: 200, geojson: (await this.map(key)).toString('base64') }
      }
      const children = key === rootCode ? q.provinces : this.nodes[key]!.children
      return ok({ parent: key, results: children.map(id => this.describe(this.nodes[id]!)) })
    }
    if (q.action === 'search') {
      const needle = q.q.toLowerCase()
      const results = Object.values(this.nodes).filter(n => n.searchText?.toLowerCase().includes(needle))
        .sort((a,b) => Number(b.name.toLowerCase() === needle) - Number(a.name.toLowerCase() === needle)
          || [...a.name].length - [...b.name].length || Number(a.adcode) - Number(b.adcode))
      return ok({ query: q.q, results: results.slice(0,q.limit).map(n => this.describe(n)) })
    }
    const result = await this.reverse(q)
    return result ? ok(result) : missing('坐标不在离线中国区县资源范围内')
  }

  private async reverse(q: Extract<Query, {action: 'reverse'}>) {
    const point = q.system === 'wgs84' ? gcj02(q.longitude, q.latitude) : { longitude: q.longitude, latitude: q.latitude }
    let matched: Region | undefined
    for (let depth = 0; depth < 3; depth++) {
      const raw = await this.map(matched?.adcode ?? rootCode)
      const features: {geometry: Parameters<typeof contains>[0]; properties: {adcode: string}}[] =
        JSON.parse(raw.toString('utf8').replace(/^\uFEFF/, '')).features
      const feature = features.find(f => contains(f.geometry, point.longitude, point.latitude))
      const node: Region | undefined = feature && this.nodes[feature.properties.adcode]
      if (!node) break
      matched = node
      if (!node.children.length) break
    }
    return matched && { ...this.describe(matched), ...point, inputCoordinateSystem: q.system }
  }
}

export class LocationService {
  private cached?: { key: string; index: Promise<Index> }
  constructor(private readonly root: string) {}
  async query(input: unknown) {
    const { resource, version, query } = requestSchema.parse(input)
    return this.use(index=>index.run(query),{version,resource})
  }
  async direct(input: unknown) {
    return this.use(index=>index.direct(input))
  }
  private async use<T>(run:(index:Index)=>Promise<T>, expected?:{version:string;resource:string}) {
    await regular(this.root, true)
    const active = activeSchema.parse(await json(path.join(this.root, 'active.json')))
    const folder = await regular(path.join(this.root, active.directory ?? active.version), true)
    const normalized = (await realpath(folder)).replaceAll('\\','/')
    const key = createHash('sha256').update(process.platform === 'win32' ? normalized.toLowerCase() : normalized).digest('hex')
    if (expected && (expected.version !== active.version || key !== expected.resource)) throw new Error('Different active location resource')
    const cacheKey = key + ':' + active.version
    if (this.cached?.key !== cacheKey) this.cached = { key:cacheKey, index: load(folder, active.version) }
    const current = this.cached
    try { return await run(await current.index) }
    catch (error) {
      if (this.cached === current) delete this.cached
      throw error
    }
  }
}
