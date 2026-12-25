import { z } from 'zod'
import { toJson } from '@eden/api'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { WorkspaceService } from './workspace-service.ts'
import { searchWorkspace } from './workspace-search.ts'
import { lineRequest, batchRequest, readRanges } from './workspace-lines.ts'
import { WORKSPACE_READ_HINT, toolDescription } from '../../model-prompts/tool-descriptions.ts'

const read = lineRequest.extend({ offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(4).max(262144).optional() }).strict()
const list = z.object({ path: z.string().max(4096).default('.'), offset: z.number().int().min(0).default(0),
  limit: z.number().int().min(1).max(200).default(100) }).strict()
const pattern = z.string().min(1).max(200)
const glob = z.object({ pattern, path: z.string().max(4096).default('.'), limit: z.number().int().min(1).max(50).default(50) }).strict()
const search = z.object({ regex: z.boolean().optional(), caseSensitive: z.boolean().optional(), include: pattern.optional(), query: z.string().min(1).max(200), path: z.string().max(4096).default('.'),
  limit: z.number().int().min(1).max(50).default(20) }).strict()

export function workspaceReadTools(workspace: WorkspaceService, scope: string): RuntimeTool[] {
  return [
    { name: 'read_file', revision: 'eden.workspace.read.v4', executionMode: 'parallel', description: toolDescription('read_file'),
      parameters: toJson(z.toJSONSchema(read, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
      async execute(raw, context) {
        const input = read.parse(raw)
        context.signal.throwIfAborted()
        if (input.startLine !== undefined || input.endLine !== undefined) {
          if (input.offset !== undefined || input.limit !== undefined) throw new Error('Cannot combine byte and line ranges')
          const [row] = await readRanges(workspace, scope, [lineRequest.parse(input)], context.signal)
          if (row!.error) throw new Error(row!.error)
          return toJson(row)
        }
        const result = await workspace.readForModel(scope, input.path, input.offset, input.limit)
        context.signal.throwIfAborted()
        return toJson(result)
      } },

    { name: 'read_files', revision: 'eden.workspace.batch.v1', executionMode: 'sequential', promptHint: WORKSPACE_READ_HINT, description: toolDescription('read_files'),
      parameters: toJson(z.toJSONSchema(batchRequest, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
      async execute(raw, context) {
        return toJson({ files: await readRanges(workspace, scope, batchRequest.parse(raw).files, context.signal) })
      } },
    { name: 'glob_files', revision: 'eden.workspace.glob.v1', executionMode: 'parallel', description: toolDescription('glob_files'),
      parameters: toJson(z.toJSONSchema(glob, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
      async execute(raw, context) {
        const input = glob.parse(raw)
        const location = workspace.searchLocation()
        return toJson(await searchWorkspace(location.root, input.path, input.pattern, input.limit, context.signal, location.expectedRoot, { glob: true }))
      } },
    { name: 'list_directory', executionMode: 'parallel', revision: 'eden.workspace.list.v1', description: toolDescription('list_directory'),
      parameters: toJson(z.toJSONSchema(list, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
      async execute(raw, context) {
        const input = list.parse(raw)
        context.signal.throwIfAborted()
        const directory = await workspace.list(input.path)
        const entries = directory.entries.slice(input.offset, input.offset + input.limit)
        return toJson({ path: directory.path, entries,
          nextOffset: input.offset + input.limit < directory.entries.length ? input.offset + input.limit : null })
      } },
    { name: 'search_files', revision: 'eden.workspace.search.v3', executionMode: 'parallel', description: toolDescription('search_files'),
      parameters: toJson(z.toJSONSchema(search, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
      async execute(raw, context) {
        const input = search.parse(raw)
        context.signal.throwIfAborted()
        const location = workspace.searchLocation()
        return toJson(await searchWorkspace(location.root, input.path, input.query, input.limit, context.signal, location.expectedRoot,
          { regex: input.regex, caseSensitive: input.caseSensitive, include: input.include }))
      } },
  ]
}
