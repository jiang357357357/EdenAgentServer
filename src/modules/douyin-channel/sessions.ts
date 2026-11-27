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
        || String(author.assistantId) !== String(input.assistant_id) || String(author.characterId) !== String(input.character_id))
        throw new Error('抖音会话的助手绑定已变化，请重新保存助手')
      return saved.id
    }
    const token = await acquireMonServiceToken(this.identity, this.signal)
    const client = new MonClient(this.identity.coreBaseUrl, token)
    const detail = parseCoreAssistant(await client.get(`/api/assistants/${input.assistant_id}/`, this.signal), input.assistant_id)
    if (String(detail.character.id) !== String(input.character_id)) throw new Error('抖音助手的角色已变化，请重新保存助手')
    const model = await loadMonCatalog(client, input.assistant_id, this.signal)
    if (!model.binding) throw new Error('抖音助手尚未配置可用模型')
    const session = withAccount(account, () => this.sessions.repository.create(
      input.kind === 'group' ? '抖音群聊' : '抖音私聊', [assistantParticipant(detail)],
      { sessionPurpose: 'user_chat', sourceChannel: 'douyin', channelAudience: input.kind === 'group' ? 'douyin_group' : 'douyin_private',
        locale: 'zh-CN', timezone: 'Asia/Shanghai' }, { purpose: 'user_chat', sourceChannel: 'douyin' }))
    try {
      await this.mon.catalog({ sessionId: session.id, coreBaseUrl: this.identity.coreBaseUrl, coreToken: token, serviceCredential: true })
      this.signal.throwIfAborted()
      this.database.connection.prepare('INSERT INTO douyin_conversations VALUES(?,?,?,?,?,?)')
        .run(input.user_id, input.account_id, input.kind, input.target_id, input.binding_id, session.id)
      return session.id
    } catch (error) {
      await withAccount(account, () => this.sessions.endSession(session.id, 'closed'))
      throw error
    }
  }
}
