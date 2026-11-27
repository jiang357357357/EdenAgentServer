import { douyinInteractionsSchema, douyinRespondSchema } from '@eden/api'
import type { EdenDatabase } from '@eden/store'
import type { MonServiceIdentity } from '@eden/integrations'
import type { SessionService } from '../sessions/index.ts'
import type { PermissionService } from '../permissions/index.ts'
import type { QuestionService } from '../questions/index.ts'
import { withAccount } from '../accounts/index.ts'
import { channelAccount } from './sessions.ts'

export class DouyinInteractions {
  constructor(private readonly identity: MonServiceIdentity, private readonly database: EdenDatabase,
    private readonly sessions: SessionService, private readonly permissions?: PermissionService, private readonly questions?: QuestionService) {}
  private bound(input: { user_id: string; account_id: string; binding_id: string }, sessionId: string) {
    if (input.user_id !== this.identity.userId) throw new Error('抖音请求不属于当前服务账号')
    const row = this.database.connection.prepare(`SELECT session_id FROM douyin_conversations
      WHERE user_id=? AND account_id=? AND binding_id=? AND session_id=?`).get(input.user_id, input.account_id, input.binding_id, sessionId)
    if (!row) throw new Error('抖音交互请求不属于当前账号与助手绑定')
    this.sessions.repository.ownership.assert(sessionId)
  }
  pending(raw: unknown) {
    const input = douyinInteractionsSchema.parse(raw)
    if (input.user_id !== this.identity.userId) throw new Error('抖音请求不属于当前服务账号')
    return withAccount(channelAccount(this.identity, input.user_id), () => {
      const rows = this.database.connection.prepare(`SELECT c.session_id,c.kind,c.target_id FROM douyin_conversations c
        JOIN sessions s ON s.id=c.session_id WHERE c.user_id=? AND c.account_id=? AND c.binding_id=? AND s.status='active' LIMIT 100`)
        .all(input.user_id, input.account_id, input.binding_id)
      return { permissions: rows.flatMap(row => (this.permissions?.list(String(row.session_id)) ?? []).filter(item => item.state === 'pending')
        .map(item => ({ ...item, kind: String(row.kind), targetId: String(row.target_id) }))).slice(0, 100),
      questions: rows.flatMap(row => (this.questions?.list(String(row.session_id)) ?? [])
        .map(item => ({ ...item, kind: String(row.kind), targetId: String(row.target_id) }))).slice(0, 100) }
    })
  }
  respond(raw: unknown) {
    const input = douyinRespondSchema.parse(raw)
    return withAccount(channelAccount(this.identity, input.user_id), () => {
      this.bound(input, input.session_id)
      if (input.kind === 'permission') {
        const request = this.permissions?.list(input.session_id).find(item => item.id === input.id && item.state === 'pending')
        if (!request || typeof input.allowed !== 'boolean') throw new Error('审批请求不存在、已结束或未提供决定')
        this.permissions!.resolve(input.id, input.allowed)
      } else {
        const request = this.questions?.list(input.session_id).find(item => item.id === input.id)
        if (!request || !input.answers) throw new Error('提问不存在、已结束或未提供回答')
        this.questions!.resolve(input.id, input.answers)
      }
      return { resolved: true }
    })
  }
  waiting(sessionId: string, turnId: string) {
    return Boolean(this.database.connection.prepare(`SELECT 1 FROM permission_requests WHERE session_id=? AND turn_id=? AND state='pending'
      UNION ALL SELECT 1 FROM question_requests WHERE session_id=? AND turn_id=? AND state='pending' LIMIT 1`).get(sessionId, turnId, sessionId, turnId))
  }
  async cancel(raw: unknown) {
    const input = douyinInteractionsSchema.parse(raw)
    if (input.user_id !== this.identity.userId) throw new Error('抖音请求不属于当前服务账号')
    const ids = this.database.connection.prepare('SELECT session_id FROM douyin_conversations WHERE user_id=? AND account_id=? AND binding_id=?')
      .all(input.user_id, input.account_id, input.binding_id).map(row => String(row.session_id))
    await withAccount(channelAccount(this.identity, input.user_id), async () => {
      for (const id of ids) { this.bound(input, id); await this.sessions.cancel(id) }
    })
    return { cancelled: true }
  }
}
