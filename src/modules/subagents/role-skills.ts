import type { SkillRepository } from '../skills/index.ts'
import { roleSkillInstruction } from '../../model-prompts/subagents.ts'

export interface RoleSkillSnapshot {
  name: string; contentHash: string; workspaceRoot: string; content: string
  /** Absent on earlier saved snapshots; required when accepting newly captured role skills. */
  toolDependencies?: { name: string; alternatives: string[] }[]
}

/** Installed instruction content only; no files are executed or permissions restored. */
export function captureRoleSkills(names: string[], repository?: SkillRepository): RoleSkillSnapshot[] {
  if (names.length && !repository) throw new Error('Role skill resolution is unavailable')
  if (new Set(names).size !== names.length) throw new Error('Role skill names must be distinct')
  let total = 0
  return names.map(name => {
    const skill = repository!.read(name, true, { scope: { profile: 'subagent', sourceChannel: 'internal' } })
    if (skill.standalone || !skill.profiles.includes('subagent')) throw new Error(`Role skill does not declare the subagent profile: ${name}`)
    if (skill.scopeMismatch) throw new Error(`Role skill is unavailable in internal sessions: ${name}`)
    if (!skill.enabled || !skill.modelInvocable || !skill.available || typeof skill.content !== 'string') throw new Error(`Role skill is unavailable: ${name}; missing tools: ${skill.missingTools.join(', ') || 'none'}`)
    total += Buffer.byteLength(skill.content)
    if (total > 256 * 1024) throw new Error('Role skill instructions exceed 256 KiB; narrow the skill selection')
    return { name, contentHash: skill.contentHash, workspaceRoot: skill.workspaceRoot, content: skill.content,
      toolDependencies: repository!.toolDependencies(name) }
  })
}

export function roleSkillPrompt(snapshots: RoleSkillSnapshot[]): string {
  return snapshots.length ? roleSkillInstruction(snapshots) : ''
}
