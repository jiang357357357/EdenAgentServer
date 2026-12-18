import type { SQLOutputValue } from 'node:sqlite'
import type { EdenDatabase } from '@eden/store'
import { WorkspaceRepository } from '../workspace/index.ts'
import type { SkillSnapshot } from './snapshot.ts'
import { codeToolIdentity, skillScopeMismatch, skillScopesOverlap, type SkillCapabilities, type SkillScope } from './availability.ts'
import type { SaveScope } from './authored-scope.ts'

type Row = Record<string, SQLOutputValue>
type Entry = { data: SkillSnapshot; scope: SaveScope; root: string; enabled: boolean; updatedAt: number }
const unpack = (row: Row): SkillSnapshot => JSON.parse(String(row.snapshot_json))

// Keep proposed code in memory until approval and tests finish. No pending snapshot is discoverable.
export class AuthoredStore {
  private readonly workspace: WorkspaceRepository
  constructor(private readonly database: EdenDatabase, sessionId: string, private readonly roots: () => Map<SaveScope, string>,
    private readonly candidates: () => Row[], private readonly audience: SkillScope) {
    this.workspace = new WorkspaceRepository(database, sessionId)
  }

  private entry(row: Row): Entry | undefined {
    if (row.builtin || row.contributed || JSON.parse(String(row.source_json)).type !== 'generated') return
    const data = unpack(row)
    if (data.codeTools?.length && !data.authoredCode) return
    if (!data.modelInvocable || skillScopeMismatch(data, this.audience)) return
    return { data, scope: String(row.scope) as SaveScope, root: String(row.workspace_root),
      enabled: Boolean(row.enabled), updatedAt: Number(row.updated_at) }
  }

  list() {
    const seen = new Set<string>(), entries: Entry[] = []
    for (const row of this.candidates()) {
      if (seen.has(String(row.name))) continue
      seen.add(String(row.name))
      const entry = this.entry(row)
      if (entry) entries.push(entry)
    }
    return entries
  }

  private lookup(name: string, creating: boolean) {
    const row = this.candidates().find(item => item.name === name)
    if (creating) {
      if (row) throw new Error('同名技能或工具已存在，请选择其他名称或使用更新操作')
      return
    }
    const existing = row && this.entry(row)
    if (!existing) throw new Error('当前范围内没有可管理的同名自建技能或工具')
    return existing
  }

  begin(name: string, creating = false, requested?: SaveScope) {
    const previous = this.lookup(name, creating), roots = this.roots()
    const scope = previous?.scope ?? requested ?? (roots.has('project') ? 'project' : 'session')
    const root = previous?.root ?? roots.get(scope)
    if (root === undefined) throw new Error('当前范围不可用，请先选择工作区或明确当前角色')
    const revision = this.workspace.revision()
    const check = () => {
      const current = this.lookup(name, creating)
      if (revision !== this.workspace.revision() || roots.get(scope) !== this.roots().get(scope)
        || previous?.root !== current?.root || previous?.data.contentHash !== current?.data.contentHash
        || previous?.enabled !== current?.enabled || previous?.updatedAt !== current?.updatedAt)
        throw new Error('工作区或能力已变化，请重新检查后再操作')
    }
    const commit = (change: SkillSnapshot | 'enable' | 'disable' | 'uninstall', verify: () => void) => this.database.transaction(() => {
      check()
      const db = this.database.connection
      if (typeof change === 'object') {
        if (change.name !== name) throw new Error('请保留原名称')
        db.prepare(`INSERT INTO installed_skills(name,workspace_root,scope,snapshot_json,source_json,enabled,updated_at)
          VALUES(?,?,?,?,?,?,?) ON CONFLICT(name,workspace_root) DO UPDATE SET snapshot_json=excluded.snapshot_json,updated_at=excluded.updated_at`)
          .run(name, root, scope, JSON.stringify(change), JSON.stringify({ type: 'generated', uri: '', ref: '', subpath: '' }),
            Number(previous?.enabled ?? true), Date.now())
      } else if (change === 'uninstall') db.prepare('DELETE FROM installed_skills WHERE name=? AND workspace_root=?').run(name, root)
      else db.prepare('UPDATE installed_skills SET enabled=?,updated_at=? WHERE name=? AND workspace_root=?')
        .run(Number(change === 'enable'), Date.now(), name, root)
      verify()
    })
    return { previous, scope, root, revision, check, commit }
  }

  validate(data: SkillSnapshot, capabilities: SkillCapabilities) {
    if (!data.modelInvocable || skillScopeMismatch(data, this.audience)) throw new Error('技能必须允许在当前会话读取')
    const others = this.candidates().filter(row => row.name !== data.name).map(unpack)
    for (const tool of data.codeTools ?? []) {
      const identity = codeToolIdentity(data, tool.name)
      const taken = capabilities.tools.some((name, index) => name === tool.name && capabilities.identities?.[index] !== identity)
        || capabilities.conflicts?.some(item => item.name === tool.name)
        || others.some(other => skillScopesOverlap(data, other) && other.codeTools?.some(item => item.name === tool.name))
      if (taken || ['read_skill', 'write_diary'].includes(tool.name) || tool.name.startsWith('eden_'))
        throw new Error('工具名称已保留或存在冲突，请更名后重试 ' + tool.name)
    }
  }
}
