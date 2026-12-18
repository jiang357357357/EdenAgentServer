import { z } from 'zod'
import { toJson } from '@eden/api'
import { ProcessTimeoutError, terminalEnvironmentCheck } from '@eden/execution'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { CommandService } from '../commands/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import { WorkspaceService } from './workspace-service.ts'
import { workspaceReadTools } from './workspace-read-tools.ts'
import { workspaceWriteTools } from './workspace-write-tools.ts'
import { workspaceFileTools } from './workspace-file-tools.ts'
import { toolDescription } from '../../model-prompts/tool-descriptions.ts'
import { terminalToolContext } from '../../model-prompts/terminal.ts'
import { localImageTool } from './image-tool.ts'

const commandSchema = z.object({
  command: z.string().min(1).max(65536).optional(),
  checkEnvironment: z.enum(['local', 'npm']).optional(),
  wslLogin: z.boolean().optional(),
  timeoutSeconds: z.number().int().min(1).max(600).default(30),
}).strict().refine(p => (p.command === undefined) !== (p.checkEnvironment === undefined),
  'Specify exactly one of command or checkEnvironment')

async function commandResult(run: () => ReturnType<CommandService['execute']>) {
  try { return toJson(await run()) }
  catch (error) {
    if (!(error instanceof ProcessTimeoutError)) throw error
    return toJson({ timedOut: true, timeoutMs: error.timeoutMs, exitCode: null, error: error.message,
      stdout: error.stdout, stderr: error.stderr, outputTruncated: error.outputTruncated })
  }
}

export function workspaceTools(workspace: WorkspaceService, permissions: PermissionService, sessionId: string, turnId: string, commands: CommandService, _workspaceOnly = false, actorId?: string | number): RuntimeTool[] {
  const scope = JSON.stringify([sessionId, turnId, actorId ?? null])
  const terminal = sessionId === '00000000-0000-4000-8000-000000000000' ? null : commands.snapshot(sessionId).terminal
  return [
    ...workspaceReadTools(workspace, scope),
    localImageTool(workspace),
    ...workspaceWriteTools(workspace, permissions, sessionId, turnId, scope),
    ...workspaceFileTools(workspace, permissions, sessionId, turnId, scope, actorId),
    {
      name: 'exec_command', revision: 'eden.workspace.exec.v4', executionMode: 'sequential',
      description: `${toolDescription('exec_command')}\n${terminalToolContext(terminal)}`,
      outcome: result => {
        if (!result || typeof result !== 'object' || Array.isArray(result)) return 'failed'
        if (result.timedOut === true) return 'unknown'
        return result.exitCode === 0 ? 'completed' : 'failed'
      },
      parameters: toJson(z.toJSONSchema(commandSchema, { io: 'input' })) as Record<string, import('@eden/api').JsonValue>,
      async execute(input, context) {
        const params = commandSchema.parse(input)
        const location = workspace.snapshot(true), root = location.root
        const snapshot = commands.snapshot(sessionId)
        if (params.wslLogin && snapshot.terminal.kind !== 'wsl') throw new Error('wslLogin 仅适用于 WSL 终端')
        const command = params.command ?? terminalEnvironmentCheck(params.checkEnvironment!, snapshot.terminal.kind)
        await permissions.request({ ...context, sessionId, turnId }, 'command.execute', root, toJson({ ...params, command, execution: snapshot }))
        return workspace.mutateCommand(root, context.signal, () => commandResult(() => commands.execute(snapshot, root, command,
          context.signal, params.timeoutSeconds * 1000, params.wslLogin)), location)
      }
    },
  ]
}
