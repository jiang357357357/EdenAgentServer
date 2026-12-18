import type { SkillSnapshot } from './snapshot.ts'
import type { SessionSourceChannel } from '@eden/api'

export interface SkillScope { profile: string; sourceChannel?: SessionSourceChannel; owner?: string }
type ScopedSkill = Pick<SkillSnapshot, 'profiles' | 'channels'>

// Old snapshots and general-purpose skills have no channel restriction.
export function skillScopeMismatch(skill: ScopedSkill, scope: SkillScope) {
  if (skill.channels && !skill.channels.includes(scope.sourceChannel ?? 'app')) return 'channel' as const
  if (!supportsSkillProfile(skill.profiles, scope.profile)) return 'profile' as const
}

export function modelCanUseSkillTools(skill: ScopedSkill & { enabled: boolean; modelInvocable: boolean }, scope: SkillScope) {
  return skill.enabled && skill.modelInvocable && !skillScopeMismatch(skill, scope)
}

export function modelCanReadSkill(skill: ScopedSkill & { enabled: boolean; modelInvocable: boolean; standalone?: boolean }, scope: SkillScope) {
  return !skill.standalone && modelCanUseSkillTools(skill, scope)
}

export interface SkillCapabilities { scope?: SkillScope; tools: readonly string[]; codeToolsAvailable: boolean; identities?: readonly string[];
  conflicts?: readonly { name: string; identities: string[] }[] }

export function codeToolIdentity(skill: Pick<SkillSnapshot, 'name' | 'standalone'>, name: string) {
  return skill.standalone ? `custom:${name}` : `skill:${skill.name}:${name}`
}

export function isCodeToolId(id?: string) {
  return Boolean(id?.startsWith('skill:') || id?.startsWith('custom:'))
}

export function skillAvailability(skill: ScopedSkill & Pick<SkillSnapshot, 'name' | 'tools' | 'codeTools' | 'standalone'>, capabilities: SkillCapabilities,
  scope = capabilities.scope) {
  const scopeMismatch = scope && skillScopeMismatch(skill, scope)
  if (scopeMismatch) return { available: false, scopeMismatch, missingTools: [], toolConflicts: [] }
  // Instruction-only skills can describe many workflows without requiring all of their tools.
  if (!skill.tools.length) return { available: true, missingTools: [], toolConflicts: [] }
  const known = new Set(capabilities.tools)
  const identities = capabilities.identities ? new Set(capabilities.identities) : undefined
  const missingTools = skill.tools.filter(name => !known.has(name) || Boolean(identities && skill.codeTools?.some(tool => tool.name === name)
    && !identities.has(codeToolIdentity(skill, name))))
  const toolConflicts = (capabilities.conflicts ?? []).filter(conflict => conflict.identities.includes(codeToolIdentity(skill, conflict.name)))
  return { available: missingTools.length === 0, missingTools, toolConflicts }
}

const defaultProfiles = ['user_chat', 'self_awake']
function effectiveProfiles(profiles: readonly string[]) { return profiles.length ? profiles : defaultProfiles }

export function supportsSkillProfile(profiles: readonly string[], profile: string) {
  return effectiveProfiles(profiles).includes(profile)
}

export function skillScopesOverlap(left: ScopedSkill, right: ScopedSkill) {
  return (!left.channels || !right.channels || left.channels.some(channel => right.channels!.includes(channel)))
    && effectiveProfiles(left.profiles).some(profile => supportsSkillProfile(right.profiles, profile))
}
