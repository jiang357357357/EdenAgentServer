import { DatabaseSync } from 'node:sqlite'
import baseline from './core-schema.json' with { type: 'json' }

// The service database owns its SQLite header independently of Agent account stores.
const application = 0x4544454e
export const businessSchemaVersion = 1

export function businessVersion(db: DatabaseSync) {
  const app = db.prepare('PRAGMA application_id').get()?.application_id
  const version = db.prepare('PRAGMA user_version').get()?.user_version
  if (app === 0 && version === 0) return 0
  if (app !== application || version !== businessSchemaVersion)
    throw Error('业务库标识或版本不受支持，禁止覆盖或降级')
  return businessSchemaVersion
}

function verifyColumns(db: DatabaseSync) {
  const expected = new DatabaseSync(':memory:')
  try {
    expected.exec('BEGIN')
    for (const sql of baseline.ddl) expected.exec(sql)
    const columns = (source:DatabaseSync) => source.prepare(`SELECT m.name AS tbl,p.name,p.type,p.pk,p."notnull",p.dflt_value
      FROM sqlite_schema m JOIN pragma_table_info(m.name) p
      WHERE m.type='table' AND m.name NOT LIKE 'sqlite_%'`).all().map(row=>JSON.stringify(row))
    const actual = new Set(columns(db))
    if (columns(expected).some(column => !actual.has(column))) throw Error('业务库结构与当前版本不匹配，拒绝接管')
  } finally { expected.close() }
}

/** Verify the historical import boundary before adopting a database. Never synthesize missing history. */
export function verifyBusinessSchema(db: DatabaseSync) {
  const version = businessVersion(db)
  const applied = new Set(db.prepare('SELECT app,name FROM django_migrations').all().map(row=>row.app+'/'+String(row.name)))
  const missing = baseline.migrations.filter(([app,name])=>!applied.has(app+'/'+name))
  if (missing.length) throw Error('服务库仍缺少 '+missing.length+' 项迁移，不能独立接管')
  verifyColumns(db)
  return version
}

export function adoptBusinessSchema(db: DatabaseSync) {
  if (!db.isTransaction) throw Error('业务库升级必须在事务中执行')
  if (verifyBusinessSchema(db) === 0)
    db.exec('PRAGMA application_id='+application+'; PRAGMA user_version='+businessSchemaVersion)
}
