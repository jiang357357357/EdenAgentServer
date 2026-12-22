import { MonClient, acquireMonServiceToken } from '@eden/integrations'
import type { MonServiceIdentity } from '@eden/integrations'
import type { EdenDatabase } from '@eden/store'
import type { DouyinTurn } from '@eden/api'
import { accountKey, withAccount } from '../accounts/index.ts'
import { assistantParticipant, loadMonCatalog, parseCoreAssistant } from '../mon/index.ts'
import type { MonBindingService } from '../mon/index.ts'
import type { SessionService } from '../sessions/index.ts'

export function channelAccount(identity: MonServiceIdentity, userId: string) {
  return { key: accountKey(identity.coreBaseUrl, userId), userId, coreBaseUrl: identity.coreBaseUrl }
}

export class DouyinSessions {
  constructor(private readonly identity: MonServiceIdentity, private readonly database: EdenDatabase,
    private readonly sessions: SessionService, private readonly mon: MonBindingService, private readonly signal: AbortSignal) {}

  async resolve(input: DouyinTurn): Promise<string> {
    const row = this.database.connection.prepare(`SELECT session_id FROM douyin_conversations
      WHERE user_id=? AND account_id=? AND kind=? AND target_id=? AND binding_id=?`)
      .get(input.user_id, input.account_id, input.kind, input.target_id, input.binding_id)
    const account = channelAccount(this.identity, input.user_id)
    if (row) {
      const saved = withAccount(account, () => this.sessions.repository.read(String(row.session_id)))
      const author = saved.participants[0]
      if (saved.status !== 'active' || !author || typeof author !== 'object' || Array.isArray(author)
        || String(author.characterId) !== String(input.character_id))
        throw new Error('抖音会话的角色绑定已变化，请重新保存角色')
      if (!saved.archived) return saved.id
      if (this.sessions.isRunning(saved.id) || this.database.connection.prepare(
        "SELECT 1 FROM inputs WHERE session_id=? AND state IN ('queued','running','held') LIMIT 1").get(saved.id))
        throw new Error('请等待当前抖音任务结束后再切换会话')
    }
    const token = await acquireMonServiceToken(this.identity, this.signal)
    const client = new MonClient(this.identity.coreBaseUrl, token)
    const detail = parseCoreAssistant(await client.get(`/api/agent/characters/${input.character_id}/`, this.signal), input.character_id)
    if (String(detail.character.id) !== String(input.character_id)) throw new Error('抖音角色已变化，请重新绑定')
    const model = await loadMonCatalog(client, input.character_id, this.signal)
    if (!model.binding) throw new Error('抖音角色尚未配置可用模型')
    const session = withAccount(account, () => this.sessions.repository.create(
      input.kind === 'group' ? '抖音群聊' : '抖音私聊', [assistantParticipant(detail)],
      { sessionPurpose: 'user_chat', sourceChannel: 'douyin', channelAudience: input.kind === 'group' ? 'douyin_group' : 'douyin_private',
        locale: 'zh-CN', timezone: 'Asia/Shanghai' }, { purpose: 'user_chat', sourceChannel: 'douyin' }))
    try {
      await this.mon.catalog({ sessionId: session.id, coreBaseUrl: this.identity.coreBaseUrl, coreToken: token, serviceCredential: true })
      this.signal.throwIfAborted()
      const scope = [input.user_id, input.account_id, input.kind, input.target_id, input.binding_id]
      if (row) {
        const updated = this.database.connection.prepare(`UPDATE douyin_conversations SET session_id=?
          WHERE user_id=? AND account_id=? AND kind=? AND target_id=? AND binding_id=? AND session_id=?`)
          .run(session.id, ...scope, String(row.session_id))
        if (updated.changes !== 1) throw new Error('抖音会话绑定已变化')
      } else {
        this.database.connection.prepare('INSERT INTO douyin_conversations VALUES(?,?,?,?,?,?)').run(...scope, session.id)
      }
      return session.id
    } catch (error) {
      await withAccount(account, () => this.sessions.endSession(session.id, 'closed'))
      throw error
    }
  }
}
