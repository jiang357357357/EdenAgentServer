import { isCodeToolId, modelCanReadSkill, skillScopeMismatch, type SkillRepository, type SkillScope, type SkillCapabilities } from '../skills/index.ts'
import type { CapabilitySelection } from './selection-repository.ts'
import type { ToolRegistry } from './tool-registry.ts'

// Only explicit dependencies need the host catalog. Resolve it at most once per synchronous operation.
export function registryCapabilities(resolve: () => ToolRegistry, scope: SkillScope, codeToolsAvailable = false): SkillCapabilities {
  let catalog: ToolRegistry | undefined, names: string[] | undefined, ids: string[] | undefined
  const registry = () => catalog ??= resolve()
  return { scope, codeToolsAvailable,
    get tools() { return names ??= registry().tools.map(tool => tool.name) },
    get identities() { return ids ??= registry().tools.map(tool => tool.identity!) },
    get conflicts() { return registry().conflicts },
  }
}

export function scopedSelections(repository: SkillRepository, saved: CapabilitySelection[], scope: SkillScope) {
  if (!saved.some(item => item.kind === 'skill' || isCodeToolId(item.key))) return saved
  const excluded = new Set(repository.list(false).filter(skill => skillScopeMismatch(skill, scope)).map(skill => skill.name))
  return saved.filter(item => item.kind === 'skill' ? !excluded.has(item.key)
    : !isCodeToolId(item.key) || !excluded.has(item.key.split(':')[1]!))
}

export function selectSkill(repository: SkillRepository, registry: () => ToolRegistry, name: string, scope: SkillScope) {
  const skill = repository.read(name, false, { capabilities: registryCapabilities(registry, scope) })
  if (!modelCanReadSkill(skill, scope)) throw new Error(`Skill unavailable in this session: ${name}`)
  const tools = [...new Map(skill.tools.flatMap(dependency => {
    const tool = registry().lookup(skill.codeTools?.some(item => item.name === dependency) ? `skill:${skill.name}:${dependency}` : dependency)
    return tool ? [[tool.identity!, registry().binding(tool)] as const] : []
  })).values()]
  const selection: CapabilitySelection = { kind: 'skill', key: skill.name, revision: skill.contentHash, workspaceRoot: skill.workspaceRoot, contextRoot: '', tools, enabled: true }
  return { selection, missingTools: skill.missingTools }
}

export function skillSelectionCurrent(repository: SkillRepository, selection: CapabilitySelection, scope: SkillScope): boolean {
  try {
    const current = repository.read(selection.key, false, { capabilities: false })
    return modelCanReadSkill(current, scope)
      && current.contentHash === selection.revision && current.workspaceRoot === selection.workspaceRoot
  } catch { return false }
}

export function availableSkillSummaries(repository: SkillRepository, registry: ToolRegistry, scope: SkillScope) {
  return repository.list(registryCapabilities(() => registry, scope)).filter(skill => modelCanReadSkill(skill, scope))
    .map(({ name, description, available, missingTools, toolConflicts }) => ({ name, description: description.slice(0, 240), available, missingTools, toolConflicts }))
}
