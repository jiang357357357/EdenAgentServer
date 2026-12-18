import type { RuntimeTool } from '@eden/runtime-pi'
import type { SkillService } from './service.ts'
import { codeToolIdentity, modelCanUseSkillTools, type SkillScope } from './availability.ts'

export function directSkillTools(service: SkillService, executor: RuntimeTool, scope: SkillScope): RuntimeTool[] {
  if (!service.codeToolsAvailable) return []
  // Do not evaluate capabilities here: constructing the host catalog must not recursively construct itself.
  const repository = service.repository.forAudience(scope)
  return repository.list(false).filter(skill => modelCanUseSkillTools(skill, scope))
    .flatMap(skill => (skill.codeTools ?? []).map((tool): RuntimeTool => ({
      identity: codeToolIdentity(skill, tool.name), source: skill.standalone ? 'custom' : 'skill',
      name: tool.name, description: tool.description, parameters: tool.parameters,
      revision: `${skill.standalone ? 'custom' : 'skill'}:${skill.name}:${skill.contentHash}:${skill.workspaceRoot}`, executionMode: 'sequential' as const,
      execute(raw, context) {
        repository.read(skill.name, false, { expectedContentHash: skill.contentHash, expectedWorkspaceRoot: skill.workspaceRoot, capabilities: false })
        return executor.execute({ name: skill.name, tool: tool.name, arguments: raw }, context)
      },
    })))
}
