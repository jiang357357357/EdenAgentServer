import { coreDatabase } from '@eden/store'
import { existsSync, readFileSync, realpathSync, lstatSync } from 'node:fs'
import path from 'node:path'

/** Bind only an existing database belonging to the same local deployment. */
export function workspaceAccountFile(root?: string, source?: string, standalone = false) {
  if (!root || !source) return
  const url = new URL(source)
  if (!localSource(url)) return
  // The Agent-owned standard location is authoritative. Legacy configuration is
  // only a discovery path for older installations with no standard database.
  if (standalone && existsSync(coreDatabase(root))) return standaloneDatabase(root)
  const dev = path.join(root, 'Core', '.monconfig')
  const portable = !existsSync(dev)
  const file = portable ? path.join(root, 'runtime', 'core', '.monconfig') : dev
  if (!existsSync(file)) return
  return configuredDatabase(root, url, file, portable)
}

function standaloneDatabase(root: string) {
  const db = coreDatabase(root)
  if (!existingFile(root, db)) return
  return { db, mediaRoot: path.join(root, 'Data', 'Core', 'File') }
}

function configuredDatabase(root: string, url: URL, file: string, portable: boolean) {
  const values = readSettings(file)
  if (url.port !== (values.get('[server]PORT') || '40011')) return
  if (values.get('[django]DB_ENGINE') !== 'django.db.backends.sqlite3') return
  const name = values.get('[django]DB_NAME')
  if (!name) return
  const db = portable ? coreDatabase(root) : path.resolve(path.dirname(file), name)
  if (!existingFile(root,db)) return
  const media = portable ? path.join(root,'Data','Core','File')
    : path.resolve(path.dirname(file),values.get('[storage]MEDIA_ROOT') || 'Data/File')
  return {db,mediaRoot:within(root,media) ? media : undefined}
}

function localSource(url: URL) {
  return ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && url.pathname === '/' &&
    ['http:', 'https:'].includes(url.protocol) && !url.search && !url.hash && !url.username && !url.password
}

function readSettings(file: string) {
  let section = ''
  const values = new Map<string, string>()
  for (const raw of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim().replace(/\s+[;#].*$/, '')
    if (line.startsWith('[')) section = line.toLowerCase()
    const match = /^([\w]+)\s*=\s*(.*)$/.exec(line)
    if (match) values.set(section + match[1]!.toUpperCase(), match[2]!.trim())
  }
  return values
}

function existingFile(root: string, db: string) {
  if (!within(root, db) || !existsSync(db) || !lstatSync(db).isFile()) return
  if (!within(realpathSync(root), realpathSync(db))) return
  return db
}

function within(root: string, file: string) {
  const relative = path.relative(root, file)
  return !relative.startsWith('..') && !path.isAbsolute(relative)
}
