import { rpcMethods } from '@eden/api'
import { ProjectRepository } from '../../modules/projects/index.ts'
import type { SessionService } from '../../modules/sessions/index.ts'
import type { WorkspaceService } from '../../modules/workspace/index.ts'
import { contractHandler } from './contract-handler.ts'

export function projectRoutes(workspace: WorkspaceService, sessions: SessionService) {
  const repository = sessions.repository
  const projects = new ProjectRepository(repository.database)
  return {
    'project.list': contractHandler(rpcMethods['project.list'], () => projects.list()),
    'project.create': contractHandler(rpcMethods['project.create'], ({ name, path }) =>
      projects.create(name, workspace.validateExternalRoot(path))),
    'project.move_session': contractHandler(rpcMethods['project.move_session'], ({ sessionId, expectedProjectId, projectId }) => {
      const { result, event } = repository.database.transaction(() => {
        const session = repository.read(sessionId)
        if (session.purpose !== 'user_chat' || session.sourceChannel !== 'app' || session.archived || session.status !== 'active')
          throw new Error('只有当前会话列表中的会话可以移动')
        const source = session.projectId ?? null
        if (source !== expectedProjectId) throw new Error('会话归属已变更，请刷新后再移动')
        if (sessions.isRunning(sessionId) || session.executionStatus !== 'idle')
          throw new Error('会话正在运行，请等本轮结束后再移动')
        const previousPath = workspace.forSession(sessionId).info().path
        if (source === projectId) return { result: {
          sessionId, projectId, projectRevision: session.projectRevision ?? '0', previousPath, currentPath: previousPath, changed: false,
        } }

        projects.setSessionProject(sessionId, projectId)
        const scoped = workspace.forSession(sessionId)
        const current = scoped.info()
        if (projectId) {
          if (current.status !== 'ready' || workspace.validateExternalRoot(current.path) !== current.path)
            throw new Error('目标项目工作区不可用，请检查文件夹后再移动')
        }
        const projectRevision = scoped.invalidateSessionSelection()
        const result = { sessionId, projectId, projectRevision, previousPath, currentPath: current.path, changed: true }
        const event = repository.events.insert(sessionId, null, 'workspace.changed', {
          ...result, sessionID: sessionId, path: current.path, runtimeOrigin: repository.origin,
        })
        return { result, event }
      })
      if (event) repository.events.publish(event)
      return result
    }),
  }
}
