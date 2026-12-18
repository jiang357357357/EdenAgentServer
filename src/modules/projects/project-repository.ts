import { randomUUID } from 'node:crypto'
import type { EdenDatabase } from '@eden/store'
import { currentAccount, SessionOwnership } from '../accounts/index.ts'

const localAccountKey = 'local'

export class ProjectRepository {
  private readonly sessions: SessionOwnership
  private readonly local: boolean

  constructor(private readonly database: EdenDatabase) {
    this.sessions = new SessionOwnership(database)
    this.local = database.connection.prepare("SELECT value FROM realm_meta WHERE key='origin'").get()?.value === 'local'
  }

  private account(): string {
    if (this.local) return localAccountKey
    const key = currentAccount()?.key
    if (!key) throw new Error('请先登录后使用项目')
    return key
  }

  create(name: string, path: string) {
    const account = this.account()
    const project = { id: randomUUID(), name, path, createdAt: Date.now() }
    this.database.connection.prepare('INSERT INTO projects (id, account_key, name, workspace_root, created_at) VALUES (?,?,?,?,?)')
      .run(project.id, account, name, path, project.createdAt)
    return project
  }

  list() {
    return this.database.connection.prepare('SELECT id,name,workspace_root,created_at FROM projects WHERE account_key=? ORDER BY created_at DESC,id')
      .all(this.account()).map(row => ({ id: String(row.id), name: String(row.name), path: String(row.workspace_root), createdAt: Number(row.created_at) }))
  }

  setSessionProject(sessionId: string, projectId: string | null): void {
    const account = this.sessionAccount(sessionId)
    if (!account || account !== this.account()) throw new Error('会话不存在或不属于当前账号')
    if (projectId === null) {
      this.database.connection.prepare('DELETE FROM session_projects WHERE session_id=?').run(sessionId)
      return
    }
    if (!this.database.connection.prepare('SELECT 1 FROM projects WHERE id=? AND account_key=?').get(projectId, account))
      throw new Error('项目不存在或不属于当前账号')
    this.database.connection.prepare(`INSERT INTO session_projects (session_id, project_id) VALUES (?,?)
      ON CONFLICT(session_id) DO UPDATE SET project_id=excluded.project_id`).run(sessionId, projectId)
  }

  workspaceForSession(sessionId: string): string | undefined {
    const row = this.database.connection.prepare(`SELECT p.workspace_root FROM session_projects sp
      JOIN projects p ON p.id=sp.project_id WHERE sp.session_id=? AND p.account_key=?`)
      .get(sessionId, this.sessionAccount(sessionId) ?? null)
    return typeof row?.workspace_root === 'string' ? row.workspace_root : undefined
  }

  private sessionAccount(sessionId: string): string | undefined {
    return this.local ? localAccountKey : this.sessions.owner(sessionId)
  }
}
