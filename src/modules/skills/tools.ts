import { z } from 'zod'
import { skillNameSchema, jsonValue, toJson } from '@eden/api'
import type { JsonValue } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { SkillService } from './service.ts'
import type { PermissionService } from '../permissions/index.ts'
import { modelCanReadSkill, modelCanUseSkillTools, type SkillCapabilities, type SkillScope } from './availability.ts'
import { authoringTools } from './authoring-tools.ts'
import { sources } from './authored-package.ts'
import { directSkillTools } from './direct-tools.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'
import { CAPABILITY_DESCRIPTIONS } from '../../model-prompts/capabilities.ts'
import { skillCatalogFailure, skillCatalogHint } from '../../model-prompts/skills.ts'
const skillReadSchema = z.object({ name: skillNameSchema }).strict()
const skillFileSchema = skillReadSchema.extend({ path: z.string().min(1).max(1024), encoding: z.enum(['base64', 'utf8']).optional() })
const executeSchema = skillReadSchema.extend({ tool: z.string().min(2).max(64), arguments: jsonValue })

function skillReader(repository: SkillService['repository'], scope: SkillScope, capabilities?: () => SkillCapabilities) {
  return (input: z.infer<typeof skillReadSchema>, execution = false) => {
    const current = capabilities?.()
    const skill = repository.read(input.name, true, current ? { capabilities: current } : { scope })
    if (!skill.enabled || !skill.modelInvocable) throw new Error('该技能当前不可由模型调用')
    const allowed = execution ? modelCanUseSkillTools(skill, scope) : modelCanReadSkill(skill, scope)
    if (!allowed || skill.scopeMismatch) throw new Error('该技能不适用于当前会话场景')
    return skill
  }
}

function modelSkill(skill: ReturnType<SkillService['repository']['read']>) {
  return { name: skill.name, description: skill.description, content: skill.content, tools: skill.tools, files: skill.files,
    available: skill.available, missingTools: skill.missingTools, toolConflicts: skill.toolConflicts }
}

function modelSkillFile(file: ReturnType<SkillService['repository']['file']>, encoding?: 'base64' | 'utf8') {
  if (typeof file.content !== 'string') throw new Error('技能快照文件缺少内容')
  const content = encoding === 'utf8'
    ? new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(file.content, 'base64'))
    : file.content
  return { name: file.name, path: file.path, encoding: encoding ?? file.encoding, content }
}

interface SkillSelection {
  load(name: string, expected: { contentHash: string; workspaceRoot: string }): unknown
  unload(name: string): unknown
}

export function skillTools(service: SkillService, permissions: PermissionService, sessionId: string, turnId: string,
  scope: SkillScope, capabilities?: () => SkillCapabilities, selection?: SkillSelection): RuntimeTool[] {
  const repository = service.repository.forAudience(scope)
  const read = skillReader(repository, scope, capabilities)
  const definitions = [
    { name: 'list_skills', description: toolDescription('list_skills'), schema: z.object({}).strict(),
      run: () => repository.list(capabilities?.() ?? true).filter(skill => modelCanReadSkill(skill, scope))
        .map(({ name, description, available, missingTools, toolConflicts }) => ({ name, description, available, missingTools, toolConflicts })) },
    { name: 'read_skill', description: toolDescription('read_skill'), schema: skillReadSchema,
      run: (raw: unknown) => modelSkill(read(skillReadSchema.parse(raw))) },
    { name: 'load_skill', description: toolDescription('load_skill'), schema: skillReadSchema,
      run: (raw: unknown) => {
        const skill = read(skillReadSchema.parse(raw))
        const loaded = selection?.load(skill.name, skill)
        return { ...modelSkill(skill), ...(loaded ? { loaded } : {}) }
      } },
    { name: 'unload_skill', description: CAPABILITY_DESCRIPTIONS.unload_skill, schema: skillReadSchema,
      run: (raw: unknown) => { const { name } = skillReadSchema.parse(raw); return selection?.unload(name) ?? { name, unloaded: false } } },
    { name: 'read_skill_file', description: toolDescription('read_skill_file'), schema: skillFileSchema,
      run: (raw: unknown) => {
        const input = skillFileSchema.parse(raw), skill = read(input)
        const file = repository.file(input.name, input.path, { expectedContentHash: skill.contentHash, expectedWorkspaceRoot: skill.workspaceRoot })
        return modelSkillFile(file, input.encoding)
      } },
  ]
  const promptHint = selection ? skillCatalogFailure(Boolean(service.catalogError)) : skillCatalogHint(
    repository.list(false).filter(skill => modelCanReadSkill(skill, scope))
      .slice(0, 96).map(skill => ({ name: skill.name, description: skill.description.slice(0, 240) })), Boolean(service.catalogError))
  const tools: RuntimeTool[] = [...definitions.map(definition => ({ name: definition.name, revision: 'eden.skills.v1', executionMode: 'sequential' as const,
    description: definition.description, ...(definition.name === 'list_skills' ? { promptHint } : {}), parameters: toJson(z.toJSONSchema(definition.schema)) as Record<string, JsonValue>,
    async execute(raw: unknown) { definition.schema.parse(raw); return toJson(definition.run(raw)) } })), {
    name: 'run_skill_tool', revision: 'eden.skills.v1', executionMode: 'sequential',
    description: toolDescription('run_skill_tool'),
    parameters: toJson(z.toJSONSchema(executeSchema)) as Record<string, JsonValue>,
    target(raw) {
      const input = executeSchema.parse(raw)
      read(input)
      if (!input.arguments || typeof input.arguments !== 'object' || Array.isArray(input.arguments)) throw new Error('Skill tool arguments must be an object')
      return { identity: `skill:${input.name}:${input.tool}`, input: input.arguments }
    },
    async execute(raw, context) {
      const input = executeSchema.parse(raw), metadata = read(input, true)
      const data = repository.executionSnapshot(input.name)
      const tool = data.codeTools?.find(item => item.name === input.tool)
      if (!tool) throw new Error('找不到该技能代码工具；请重新发现当前可用工具')
      const permission = data.authoredCode ? 'shell.skill.execute' : 'skill.execute'
      await permissions.request({ ...context, sessionId, turnId }, permission, data.standalone ? input.tool : `${input.name}:${input.tool}`,
        toJson({ revision: data.contentHash, workspaceRoot: metadata.workspaceRoot, command: tool.command, arguments: input.arguments, declaredPermissions: data.permissions,
          ...(data.authoredCode && { scope: metadata.scope, ...sources(data) }) }))
      context.signal.throwIfAborted()
      context.assertCurrent?.()
      repository.read(input.name, false, { expectedContentHash: data.contentHash, expectedWorkspaceRoot: metadata.workspaceRoot, capabilities: false })
      const current = read(input, true)
      if (current.contentHash !== data.contentHash || current.workspaceRoot !== metadata.workspaceRoot) throw new Error('技能在审批后发生变化，请重新提交')
      return service.execute(data, tool, input.arguments, context.signal)
    },
  }, ...authoringTools(service, permissions, sessionId, turnId, scope, capabilities)]
  return [...tools, ...directSkillTools(service, tools.find(tool => tool.name === 'run_skill_tool')!, scope)]
}
