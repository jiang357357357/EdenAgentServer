import type { EdenDatabase } from '@eden/store'
import type { SessionSummary } from './contracts.ts'

type Peer = { accountId: string; targetId: string; name?: string | undefined; avatarUrl?: string | undefined }

function snapshot(db: EdenDatabase, id: string): Peer | undefined {
  const row = db.connection.prepare('SELECT value_json FROM runtime_settings WHERE key=?').get(`channel.peer.${id}`)
  return row ? JSON.parse(String(row.value_json)) as Peer : undefined
}

// Display data belongs to this session, not to the movable channel binding or model context.
export function rememberPeer(db: EdenDatabase, id: string, peer: Peer) {
  const old = snapshot(db, id)
  const value = { accountId: peer.accountId, targetId: peer.targetId,
    name: peer.name?.trim() || old?.name, avatarUrl: peer.avatarUrl || old?.avatarUrl }
  if (JSON.stringify(value) === JSON.stringify(old)) return
  db.connection.prepare(`INSERT OR REPLACE INTO runtime_settings(key,value_json,updated_at)
    SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM session_archives WHERE session_id=?)`)
    .run(`channel.peer.${id}`, JSON.stringify(value), Date.now(), id)
}

export function channelPeer(db: EdenDatabase, session: SessionSummary): Peer | undefined {
  if (session.purpose !== 'user_chat' || !['qq', 'douyin'].includes(session.sourceChannel)) return
  const saved = snapshot(db, session.id)
  if (saved) return saved
  if (session.sourceChannel === 'qq') {
    const env = session.environment
    if (env && typeof env === 'object' && !Array.isArray(env)) {
      const targetId = env.groupQq ?? env.contactQq
      if (typeof env.botQq === 'string' && typeof targetId === 'string') return { accountId: env.botQq, targetId }
    }
    const row = db.connection.prepare(`SELECT bot_qq,contact_qq AS target FROM qq_channel_conversations WHERE session_id=?
      UNION ALL SELECT bot_qq,group_qq FROM qq_group_sessions WHERE session_id=?`).get(session.id, session.id)
    if (row) return { accountId: String(row.bot_qq), targetId: String(row.target) }
    return
  }
  const row = db.connection.prepare('SELECT account_id,target_id FROM douyin_conversations WHERE session_id=?').get(session.id)
  if (row) return { accountId: String(row.account_id), targetId: String(row.target_id) }
  // Archived legacy sessions may only have the immutable delivery key left.
  const input = db.connection.prepare(`SELECT d.request_key FROM inputs i JOIN douyin_channel_inputs d ON d.input_id=i.id
    WHERE i.session_id=? LIMIT 1`).get(session.id)
  const match = /^douyin:[^:]+:(\d+):(?:private|stranger|group):(\d+):/.exec(String(input?.request_key))
  if (match) return { accountId: match[1]!, targetId: match[2]! }
}
