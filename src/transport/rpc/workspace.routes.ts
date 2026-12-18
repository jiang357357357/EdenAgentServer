import { randomUUID } from 'node:crypto'
import { rpcMethods, workspaceSwitchSchema, workspacePathSchema, sessionIdSchema, toJson, type JsonValue } from '@eden/api'
import { contractHandler } from './contract-handler.ts'
import { ExtensionDocuments, resolveWorkspaceLink, type WorkspaceService } from '../../modules/workspace/index.ts'
import type { PermissionService } from '../../modules/permissions/index.ts'
import type { SessionService } from '../../modules/sessions/index.ts'
import { createDeadline } from '../../foundation/deadline.ts'
import { projectRoutes } from './project.routes.ts'

export function workspaceRoutes(workspace: WorkspaceService, sessions: SessionService, permissions: PermissionService) {
  const documents = new ExtensionDocuments(workspace, permissions)
  const select = (sessionId: string, change: (scoped: WorkspaceService) => ReturnType<WorkspaceService['switch']>) => {
    sessions.repository.read(sessionId)
    if (sessions.isRunning(sessionId)) throw new Error('Wait for this session’s active turn before switching its workspace')
    const scoped = workspace.forSession(sessionId)
    const changed = sessions.repository.database.transaction(() => {
      const previousPath = scoped.info().path
      const result = change(scoped)
      const event = sessions.repository.events.insert(sessionId, null, 'workspace.changed', {
        sessionID: sessionId, previousPath, path: result.currentPath,
        currentPath: result.currentPath, runtimeOrigin: sessions.repository.origin,
      })
      return { result, event }
    })
    sessions.repository.events.publish(changed.event)
    return changed.result
  }
  const handlers: Record<string, (value: JsonValue) => JsonValue | Promise<JsonValue>> = {
    'workspace.info': value => toJson(workspace.forSession(sessionIdSchema.parse(value).sessionId).info()),
    'workspace.switch': value => {
      const params = workspaceSwitchSchema.parse(value)
      return select(params.sessionId, scoped => scoped.switch(params.path))
    },
    'workspace.useDefault': value => select(sessionIdSchema.parse(value).sessionId, scoped => scoped.useDefault()),
    'workspace.list': async value => {
      const input = workspacePathSchema.parse(value)
      return toJson(await workspace.forSession(input.sessionId).list(input.path))
    },
  }
  const routes = Object.fromEntries(Object.entries(handlers).map(([method, handler]) => {
    const contract = rpcMethods[method as keyof typeof rpcMethods]
    return [method, contractHandler(contract, input => handler(toJson(input)))] as const
  }))
  return Object.assign(routes, {
    ...projectRoutes(workspace, sessions),
    'workspace.resolveLink': contractHandler(rpcMethods['workspace.resolveLink'], async ({ sessionId, path }) => {
      sessions.repository.readMetadata(sessionId)
      const target = await resolveWorkspaceLink(workspace.forSession(sessionId), path)
      sessions.repository.readMetadata(sessionId)
      return target
    }),
    'workspace.read': contractHandler(rpcMethods['workspace.read'], ({ sessionId, path, promptIfLarge }) =>
      workspace.forSession(sessionId).read(path, promptIfLarge)),
    'workspace.read.page': contractHandler(rpcMethods['workspace.read.page'], ({ sessionId, path, offset, revision }) =>
      workspace.forSession(sessionId).readPage(path, offset, revision)),
    'workspace.save': contractHandler(rpcMethods['workspace.save'], async ({ sessionId, ...input }, signal) => {
      const assertCurrent = () => { sessions.repository.readMetadata(sessionId) }
      assertCurrent()
      // Finish or cancel before the client-side RPC expires.
      const deadline = createDeadline(110_000, '等待工作区写入超时', signal)
      try {
        return await documents.access('document.save', input, {
          sessionId, turnId: randomUUID(), callId: randomUUID(), signal: deadline.signal, assertCurrent,
        })
      } finally { deadline.clear() }
    }),
  })
}
