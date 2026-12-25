import { readdir } from 'node:fs/promises'
import { z } from 'zod'

const levels = ['province','city','district']
const root = '100000'
type Node = {adcode:string;name:string;level:string;parent:string;children:string[];center?:number[] | null | undefined}
const invalid = () => new Error('地点资源不完整或格式无效')

function point(p: unknown): p is number[] {
  return Array.isArray(p) && p.length >= 2 && p.every(Number.isFinite) && Math.abs(p[0])<=180 && Math.abs(p[1])<=90
}

function ring(r: unknown) {
  return Array.isArray(r) && r.length>=4 && r.every(point) &&
    r[0]![0]===r.at(-1)![0] && r[0]![1]===r.at(-1)![1]
}

const polygon = (p:unknown) => Array.isArray(p) && p.length>0 && p.every(ring)
const collection = z.object({type:z.literal('FeatureCollection'),features:z.array(z.object({
  type:z.literal('Feature'),properties:z.object({adcode:z.union([z.string(),z.number()])}),
  geometry:z.object({type:z.enum(['Polygon','MultiPolygon']),coordinates:z.unknown()}),
})).min(1)})

function checkMap(data: unknown, id:string, expected:string[]) {
  const children = new Set<string>()
  for (const {properties,geometry} of collection.parse(data).features) {
    const p = geometry.type==='Polygon' ? [geometry.coordinates] : geometry.coordinates
    if (!Array.isArray(p) || !p.length || !p.every(polygon)) throw invalid()
    children.add(String(properties.adcode))
  }
  if (id===root) children.delete('100000_JD')
  if (children.size!==expected.length || expected.some(code=>!children.has(code))) throw invalid()
}

function checkNode(nodes:Record<string,Node>, id:string, node:Node) {
  if (id===root || node.adcode!==id || !node.name.trim() || (node.center && !point(node.center))) throw invalid()
  const parent = nodes[node.parent]
  if (node.level==='province' ? node.parent!==root :
    !parent?.children.includes(id) || levels.indexOf(parent.level)>=levels.indexOf(node.level)) throw invalid()
  if (node.children.length!==new Set(node.children).size || node.children.some(child=>nodes[child]?.parent!==id)) throw invalid()
}

export async function validateMaps(folder:string, nodes:Record<string,Node>, manifest:unknown, read:(id:string)=>Promise<Buffer>) {
  const info = z.object({levels:z.array(z.string()),counts:z.object({maps:z.number().int()})}).parse(manifest)
  if (JSON.stringify(info.levels)!==JSON.stringify(levels) || !Object.keys(nodes).length) throw invalid()
  const provinces:string[] = []
  const required = new Map([[root,provinces]])
  for (const [id,node] of Object.entries(nodes)) {
    checkNode(nodes,id,node)
    if (node.parent===root) provinces.push(id)
    if (node.children.length) required.set(id,node.children)
  }
  const files = (await readdir(folder)).filter(file=>file.endsWith('.geojson'))
  if (files.length!==required.size || info.counts.maps!==required.size) throw invalid()
  for (const [id,children] of required) {
    checkMap(JSON.parse((await read(id)).toString('utf8').replace(/^\uFEFF/,'')),id,children)
  }
  return provinces
}
