import { formerGuideNames, renamedGuides } from './builtin-aliases.ts'
import { randomUUID } from 'node:crypto'
import type { SQLOutputValue } from 'node:sqlite'
import type { EdenDatabase } from '@eden/store'
import type { SkillSnapshot } from './snapshot.ts'
import { WorkspaceRepository } from '../workspace/index.ts'
import { authoredRoots, temporaryRoot } from './authored-scope.ts'
import { AuthoredStore } from './authored-store.ts'
import { isCodeToolId, skillAvailability, skillScopesOverlap, type SkillCapabilities, type SkillScope } from './availability.ts'
export interface SkillSource { type: string; uri: string; ref: string; subpath: string }
type Expected = { expectedContentHash?: string | undefined; expectedWorkspaceRoot?: string | undefined }
export interface ContributedSkill { pluginId: string; revision: string; componentId: string; snapshot: SkillSnapshot }
type Row = Record<string, SQLOutputValue>
export class SkillRepository {
  constructor(private readonly database: EdenDatabase, private readonly workspace: () => string = () => '', private readonly contributions: () => ContributedSkill[] = () => [],
    private readonly capabilities: (sessionId?: string) => SkillCapabilities = () => ({ tools: [], codeToolsAvailable: false }),
    private readonly systemSkills: () => readonly SkillSnapshot[] = () => [],
    private readonly projectSkills: () => readonly SkillSnapshot[] = () => [],
    private readonly builtinSkills: () => readonly SkillSnapshot[] = () => [], private readonly sessionId?: string,
    private readonly contributionIssues: () => { id: string; message: string }[] = () => [],
    private readonly audience?: SkillScope) {}
  get defaultInstallScope() { return this.sessionId ? 'project' : 'user' }
  forAudience(scope: SkillScope) {
    return new SkillRepository(this.database, this.workspace, this.contributions, this.capabilities, this.systemSkills, this.projectSkills,
      this.builtinSkills, this.sessionId, this.contributionIssues, scope)
  }
  private roots(workspace = this.workspace()) {
    const audience = this.audience ?? (this.sessionId ? this.capabilities(this.sessionId).scope : undefined)
    return authoredRoots(this.database, workspace, this.sessionId, audience)
  }
  authored(sessionId: string) {
    if (this.sessionId !== sessionId || !this.audience) throw new Error('Capability authoring requires a bound session')
    return new AuthoredStore(this.database, sessionId, () => this.roots(), () => this.candidates(), this.audience)
  }
  clearTemporary(sessionId: string) {
    this.database.connection.prepare("DELETE FROM installed_skills WHERE scope='session' AND workspace_root=?").run(temporaryRoot(sessionId))
  }
  forWorkspace(workspace: () => string, projectSkills: () => readonly SkillSnapshot[] = () => [], sessionId?: string): SkillRepository {
    return new SkillRepository(this.database, workspace, this.contributions, this.capabilities, this.systemSkills, projectSkills, this.builtinSkills, sessionId, this.contributionIssues)
  }
  issues() { return this.contributionIssues() }
  hostCapabilities() { return this.capabilities(this.sessionId) }
  target(scope: string): string {
    this.assertMutableScope(scope)
    if (scope === 'user') return ''
    if (scope !== 'project') throw new Error('Unsupported skill scope')
    const root = this.workspace()
    if (!root) throw new Error('Select a workspace before installing project skills')
    return root
  }
  preview(data: SkillSnapshot, source: SkillSource, scope: string, root = this.target(scope)) {
    if (root !== this.target(scope)) throw new Error('Workspace changed while inspecting skill; inspect again')
    const warnings = this.previewWarnings(data, root)
    const id = randomUUID(), expires = Date.now() + 15 * 60000
    this.database.transaction(() => {
      this.database.connection.prepare('DELETE FROM skill_previews WHERE expires_at<?').run(Date.now())
      if (Number(this.database.connection.prepare('SELECT COUNT(*) AS n FROM skill_previews').get()?.n) >= 32) throw new Error('Too many pending skill previews')
      this.database.connection.prepare(`INSERT INTO skill_previews(id,snapshot_json,source_json,scope,expires_at,previous_hash,workspace_root,session_id,workspace_revision)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(id, JSON.stringify(data), JSON.stringify(source), scope, expires, this.hash(data.name, root), root,
          this.sessionId ?? null, this.sessionId ? new WorkspaceRepository(this.database, this.sessionId).revision() : null)
    })
    return { previewID: id, skillName: data.name, displayName: data.displayName, description: data.description, version: data.version,
      scope, workspaceRoot: root, source, tools: data.tools, profiles: data.profiles, ...(data.channels && { channels: data.channels }),
      modelInvocable: data.modelInvocable, contentHash: data.contentHash,
      fileCount: Object.keys(data.files).length, totalBytes: data.totalBytes, expiresAt: expires, warnings }
  }
  private previewWarnings(data: SkillSnapshot, root: string): string[] {
    const warnings: string[] = []
    const existing = this.list(false)
    const same = existing.find(skill => skill.name === data.name)
    if (same) warnings.push(same.workspaceRoot === root
      ? `技能 ${data.name} 已存在，安装会更新当前范围的快照。`
      : `技能 ${data.name} 已存在于 ${same.scope} 范围；实际生效项由来源优先级决定。`)
    const capabilities = this.capabilities(this.sessionId)
    for (const tool of data.codeTools ?? []) {
      // The installed catalog covers all skill tools, including channels other than the preview session.
      const others = existing.filter(skill => skill.name !== data.name && skill.enabled && skill.modelInvocable
        && skillScopesOverlap(data, skill) && skill.codeTools?.some(item => item.name === tool.name))
        .map(skill => `技能 ${skill.name}`)
      capabilities.tools.forEach((name, index) => {
        const identity = capabilities.identities?.[index]
        if (name === tool.name && !isCodeToolId(identity)) others.push(identity ?? name)
      })
      for (const conflict of capabilities.conflicts ?? []) if (conflict.name === tool.name)
        others.push(...conflict.identities.filter(identity => !isCodeToolId(identity)))
      if (others.length) warnings.push(`工具 ${tool.name} 与 ${[...new Set(others)].join('、')} 同名；冲突的技能工具不会注册。`)
    }
    return warnings
  }
  install(previewId: string) {
    return this.database.transaction(() => {
      const row = this.database.connection.prepare('SELECT * FROM skill_previews WHERE id=?').get(previewId)
      if (!row || Number(row.expires_at) < Date.now()) throw new Error('Skill preview expired; inspect the source again')
      this.assertMutableScope(String(row.scope))
      if ((row.session_id ?? null) !== (this.sessionId ?? null)) throw new Error('Skill preview belongs to another session')
      if (this.sessionId && row.workspace_revision !== new WorkspaceRepository(this.database, this.sessionId).revision())
        throw new Error('Session workspace changed after skill preview; inspect again')
      const root = String(row.workspace_root)
      if (root !== this.target(String(row.scope))) throw new Error('Skill preview belongs to another workspace; inspect again')
      const data: SkillSnapshot = JSON.parse(String(row.snapshot_json))
      if (this.hash(data.name, root) !== row.previous_hash) throw new Error('Skill changed since preview; inspect again')
      this.database.connection.prepare(`INSERT INTO installed_skills(name,workspace_root,snapshot_json,source_json,scope,enabled,updated_at)
        VALUES(?,?,?,?,?,1,?) ON CONFLICT(name,workspace_root) DO UPDATE SET
        snapshot_json=excluded.snapshot_json,source_json=excluded.source_json,updated_at=excluded.updated_at`)
        .run(data.name, root, row.snapshot_json!, row.source_json!, row.scope!, Date.now())
      this.database.connection.prepare('DELETE FROM skill_previews WHERE id=?').run(previewId)
      return this.describe(this.exact(data.name, root)!, true)
    })
  }
  discardPreview(previewId: string) {
    this.database.connection.prepare('DELETE FROM skill_previews WHERE id=?').run(previewId)
  }
  list(withCapabilities: boolean | SkillCapabilities = true) {
    const candidates = this.candidates()
    const capabilities = withCapabilities === true ? this.capabilities(this.sessionId) : withCapabilities
    const seen = new Set<string>()
    return candidates.filter(row => { const name = String(row.name); if (seen.has(name)) return false; seen.add(name); return true })
      .map(row => this.describe(row, false, capabilities, candidates.filter(other => other !== row && other.name === row.name)))
  }
  private installed(name?: string) {
    const workspace = this.workspace(), roots = [...new Set([...this.roots(workspace).values(), workspace, ''])]
    return this.database.connection.prepare(`SELECT * FROM installed_skills WHERE workspace_root IN (${roots.map(() => '?').join(',')})
      ${name ? 'AND name=?' : ''} ORDER BY name`).all(...roots, ...(name ? [name] : []))
      .sort((a, b) => roots.indexOf(String(a.workspace_root)) - roots.indexOf(String(b.workspace_root)))
  }
  private candidates() {
    const rows = this.installed()
    return [...rows.filter(row => row.scope !== 'user'), ...this.discoveredProjectRows(), ...rows.filter(row => row.scope === 'user'), ...this.contributedRows(), ...this.systemRows()]
  }
  read(name: string, includeContent = true, expected: Expected & { scope?: SkillScope; capabilities?: SkillCapabilities | false } = {}) {
    const row = this.resolve(name)
    this.assertExpected(row, expected)
    const capabilities = expected.capabilities ?? this.capabilities(this.sessionId)
    return this.describe(row, includeContent, capabilities, [], expected.scope)
  }
  executionSnapshot(name: string): SkillSnapshot {
    const row = this.resolve(name), data: SkillSnapshot = JSON.parse(String(row.snapshot_json))
    if (!row.enabled || !data.modelInvocable) throw new Error('Skill execution is disabled')
    return data
  }
  toolDependencies(name: string) {
    const row = this.resolve(name), data: SkillSnapshot = JSON.parse(String(row.snapshot_json))
    if (!data.tools.length) return []
    const capabilities = this.capabilities(this.sessionId), host = new Set(capabilities.tools)
    const local = new Set(capabilities.codeToolsAvailable ? (data.codeTools ?? []).map(tool => tool.name) : [])
    return data.tools.map(tool => ({ name: tool, alternatives: [
      ...(host.has(tool) ? [tool] : []), ...(local.has(tool) && host.has(tool) ? [tool] : []),
    ] }))
  }
  file(name: string, filename: string, expected: Expected = {}) {
    const row = this.resolve(name)
    this.assertExpected(row, expected)
    const data: SkillSnapshot = JSON.parse(String(row.snapshot_json))
    if (!Object.hasOwn(data.files, filename)) throw new Error('File is not in the installed skill snapshot')
    return { name: data.name, path: filename, encoding: 'base64', content: data.files[filename], contentHash: data.contentHash }
  }
  enable(name: string, enabled: boolean, expected: Expected = {}) {
    const row = this.resolve(name)
    this.assertMutableScope(String(row.scope))
    if (row.contributed) throw new Error('Manage this skill through its owning plugin component')
    this.assertExpected(row, expected)
    if (enabled) {
      const data: SkillSnapshot = JSON.parse(String(row.snapshot_json))
      const conflicts = this.previewWarnings(data, String(row.workspace_root)).filter(warning => warning.startsWith('工具 '))
      if (conflicts.length) throw new Error(`${conflicts.join('；')} 请处理重名后再启用。`)
    }
    if (row.builtin) {
      this.database.connection.prepare('INSERT OR REPLACE INTO runtime_settings(key,value_json,updated_at) VALUES(?,?,?)')
        .run(this.discoveredEnabledKey(row), JSON.stringify(enabled), Date.now())
      return this.read(name)
    }
    this.database.connection.prepare('UPDATE installed_skills SET enabled=?,updated_at=? WHERE name=? AND workspace_root=?')
      .run(Number(enabled), Date.now(), name, row.workspace_root!)
    return this.read(name)
  }
  uninstall(name: string, expected: Expected = {}) {
    const row = this.resolve(name)
    this.assertMutableScope(String(row.scope))
    if (row.contributed) throw new Error('Manage this skill through its owning plugin component')
    if (row.builtin) throw new Error('Discovered skills cannot be uninstalled; disable the skill or remove its source directory')
    this.assertExpected(row, expected)
    return { name, deleted: this.database.connection.prepare('DELETE FROM installed_skills WHERE name=? AND workspace_root=?').run(name, row.workspace_root!).changes > 0 }
  }
  private assertExpected(row: Row, expected: Expected) {
    const data: SkillSnapshot = JSON.parse(String(row.snapshot_json))
    if ((expected.expectedContentHash !== undefined && expected.expectedContentHash !== data.contentHash)
      || (expected.expectedWorkspaceRoot !== undefined && expected.expectedWorkspaceRoot !== row.workspace_root)) {
      throw new Error('Displayed skill or workspace changed; refresh before changing it')
    }
  }
  private assertMutableScope(scope: string) {
    if (this.sessionId && ['session', 'role', 'channel'].includes(scope)) return
    if (this.sessionId && scope !== 'project') throw new Error('Session skill mutations require project scope; manage account skills from the account control connection')
  }
  private lookup(name: string) {
    const rows = this.installed(name)
    return rows.find(item => item.scope !== 'user') ?? this.discoveredProjectRows().find(item => item.name === name)
      ?? rows.find(item => item.scope === 'user') ?? this.contributedRows().find(item => item.name === name) ?? this.systemRows().find(item => item.name === name)
  }
  canonicalName(name: string) {
    const alias = renamedGuides.get(name)
    if (!alias || this.lookup(name)) return name
    const target = this.lookup(alias.name)
    return target && JSON.parse(String(target.source_json)).type === 'builtin' ? alias.name : name
  }
  canonicalBinding(name: string, contentHash: string, workspaceRoot: string) {
    const alias = renamedGuides.get(name)
    if (workspaceRoot === '@system' && alias?.before === contentHash && this.canonicalName(name) === alias.name) {
      return { name: alias.name, contentHash: alias.after }
    }
    return { name, contentHash }
  }
  private resolve(name: string): Row {
    const row = this.lookup(this.canonicalName(name))
    if (!row) throw new Error('Skill not installed in this world and workspace')
    return row
  }
  private contributedRows(): Row[] {
    return this.contributions().sort((a, b) => a.pluginId.localeCompare(b.pluginId)).map(item => {
      return { name: item.snapshot.name, workspace_root: `@plugin/${item.pluginId}/${item.revision}`, snapshot_json: JSON.stringify(item.snapshot),
        source_json: JSON.stringify({ type: 'marketplace', uri: `plugin:${item.pluginId}`, ref: item.revision, subpath: item.componentId }), scope: 'system', enabled: 1, contributed: 1 }
    })
  }
  private discoveredEnabledKey(row: Row) {
    if (formerGuideNames.has(String(row.name)) && JSON.parse(String(row.source_json)).type === 'builtin') return `skill.builtin.enabled:${row.name}`
    return row.scope === 'project' ? `skill.project.enabled:${JSON.stringify([row.workspace_root, row.name])}` : `skill.system.enabled:${row.name}`
  }
  private discoveredProjectRows(): Row[] {
    const root = this.workspace()
    return this.projectSkills().map(data => {
      const row: Row = { name: data.name, workspace_root: root, snapshot_json: JSON.stringify(data),
        source_json: JSON.stringify({ type: 'local', uri: data.discoveredSource ?? '', ref: data.contentHash, subpath: '' }), scope: 'project', enabled: 1, builtin: 1 }
      const saved = this.database.connection.prepare('SELECT value_json FROM runtime_settings WHERE key=?').get(this.discoveredEnabledKey(row))
      if (saved) {
        const enabled: unknown = JSON.parse(String(saved.value_json))
        if (typeof enabled !== 'boolean') throw new Error('Invalid project skill enabled state')
        row.enabled = Number(enabled)
      }
      return row
    })
  }
  private systemRows(): Row[] {
    const configured = this.systemSkills()
    return [...configured, ...this.builtinSkills()].map((data, index) => {
      const former = index >= configured.length && formerGuideNames.get(data.name)
      const setting = this.database.connection.prepare('SELECT value_json FROM runtime_settings WHERE key=?')
      const saved = former
        ? setting.get(`skill.builtin.enabled:${data.name}`) ?? setting.get(`skill.system.enabled:${former}`)
        : setting.get(`skill.system.enabled:${data.name}`)
      const enabled: unknown = saved ? JSON.parse(String(saved.value_json)) : true
      if (typeof enabled !== 'boolean') throw new Error('Invalid persisted system skill enabled state')
      return { name: data.name, workspace_root: '@system', snapshot_json: JSON.stringify(data),
        source_json: JSON.stringify({ type: index < configured.length ? 'local' : 'builtin', uri: data.discoveredSource ?? '', ref: data.contentHash, subpath: '' }), scope: 'system', enabled: Number(enabled), builtin: 1 }
    })
  }
  private exact(name: string, root: string) { return this.database.connection.prepare('SELECT * FROM installed_skills WHERE name=? AND workspace_root=?').get(name, root) }
  private describe(row: Row, includeContent: boolean, capabilities: SkillCapabilities | false = this.capabilities(this.sessionId),
    shadowed: Row[] = [], scope?: SkillScope) {
    const data: SkillSnapshot = JSON.parse(String(row.snapshot_json)), source: SkillSource = JSON.parse(String(row.source_json))
    return { ...data, files: Object.keys(data.files), content: includeContent ? data.content : null, enabled: Boolean(row.enabled),
      ...(capabilities ? skillAvailability(data, capabilities, scope) : { available: false, missingTools: [], toolConflicts: [] }), scope: String(row.scope), workspaceRoot: String(row.workspace_root), sourceType: source.type,
      shadowedSources: shadowed.map(other => ({ scope: String(other.scope), workspaceRoot: String(other.workspace_root), source: JSON.parse(String(other.source_json)) as SkillSource })),
      manifest: { source, discovered: Boolean(row.builtin), workspaceRoot: String(row.workspace_root) } }
  }
  private hash(name: string, root: string): string | null {
    const row = this.exact(name, root)
    return row ? (JSON.parse(String(row.snapshot_json)) as SkillSnapshot).contentHash : null
  }
}
