import { CUA_DESKTOP_GRANT } from '../../model-prompts/cua-tools.ts'
import { z } from 'zod'
import type { EdenDatabase } from '@eden/store'
import type { SessionService } from '../sessions/index.ts'
import type { PermissionService } from '../permissions/index.ts'

const query = z.object({
  action: z.enum(['list', 'watch', 'stop', 'allow', 'deny']), user_id: z.string().min(1),
  device_id: z.string().min(1).max(128), page: z.number().int().min(0).max(19),
  input: z.string().uuid().optional(), permission: z.string().uuid().optional(),
}).strict()
const active = ['running', 'queued']

export async function deviceTasks(raw: unknown, key: string, database: EdenDatabase,
  sessions: SessionService, permissions: PermissionService) {
  const q = query.parse(raw)
  const db = database.connection
  const read = () => db.prepare(`SELECT i.id,i.session_id,i.turn_id,i.state,i.created_at,s.title,c.source_channel,
    t.updated_at AS ended FROM inputs i JOIN sessions s ON s.id=i.session_id
    JOIN session_owners o ON o.session_id=s.id JOIN session_classification c ON c.session_id=s.id
    LEFT JOIN turns t ON t.id=i.turn_id
    WHERE o.account_key=? AND (? IS NULL OR i.id=?) AND s.status='active' AND c.purpose='user_chat'
    AND NOT EXISTS (SELECT 1 FROM session_archives a WHERE a.session_id=s.id)
    AND (c.source_channel='app' OR (c.source_channel='esp32' AND EXISTS
      (SELECT 1 FROM voice_channel_sessions v WHERE v.session_id=s.id AND v.account_key=? AND v.endpoint=?)))
    ORDER BY i.state IN ('running','queued','held') DESC,i.created_at DESC,i.id LIMIT 20`)
    .all(key, q.action === 'watch' ? q.input ?? '' : null, q.action === 'watch' ? q.input ?? '' : null, key, 'esp32:' + q.device_id)
  function approval(row: ReturnType<typeof read>[number]) {
    if (row.source_channel !== 'esp32') return
    const pending = permissions.list(String(row.session_id)).find(p => p.turnId === row.turn_id && p.state === 'pending')
    if (!pending) return
    const d = pending.details
    if (desktopGrant(pending, row.turn_id))
      return { id: pending.id, text: '本轮可控制桌面、浏览器、剪贴板并录制', allow: true }
    if (pending.capability === 'device.read' && pending.resource === 'owner-esp32-devices')
      return { id: pending.id, text: '查看已绑定设备列表', allow: true }
    if (pending.capability === 'device.read' && pending.resource.startsWith('esp32-command:'))
      return { id: pending.id, text: '查询设备指令回执', allow: true }
    const device = deviceApproval(pending)
    if (device) return device
    const summary = pending.capability + ' ' + pending.resource
    if (/^[a-zA-Z0-9_ .:/-]{1,24}$/.test(summary) && JSON.stringify(d) === '{}')
      return { id: pending.id, text: summary, allow: true }
    return { id: pending.id, text: '请在电脑审批', allow: false }
  }
  let rows = read()
  if (q.action === 'watch') return { count: rows.length, state: rows[0]?.state, page: 0 }
  if (q.action !== 'list') {
    const row = rows.find(item => item.id === q.input)
    if (!row || !active.includes(String(row.state))) throw new Error('任务已变化')
    if (q.action === 'stop') {
      if (!await sessions.cancelInput(String(row.session_id), String(row.id))) throw new Error('无法停止任务')
    } else {
      const p = approval(row)
      if (!p || p.id !== q.permission || (q.action === 'allow' && !p.allow)) throw new Error('审批不可用')
      permissions.resolve(p.id, q.action === 'allow')
    }
    rows = read()
  }
  return taskPage(db, rows, q.page, approval)
}

type Pending = ReturnType<PermissionService['list']>[number]
function desktopGrant(pending: Pending, turn: unknown) {
  const d = pending.details
  return pending.capability === 'desktop.control' && pending.resource === 'Windows 当前交互桌面'
      && d && typeof d === 'object' && !Array.isArray(d) && d.scope === CUA_DESKTOP_GRANT && d.task === turn
}

function deviceApproval(pending: Pending) {
  const d = pending.details
  if (d && typeof d === 'object' && !Array.isArray(d) && typeof d.deviceId === 'number') {
    if (pending.capability === 'device.read' && d.action === 'device.status')
      return { id: pending.id, text: `查询设备 ${d.deviceId} 状态`, allow: true }
    if (pending.capability === 'device.control' && d.action === 'device.set' && typeof d.setting === 'string') {
      const labels: Record<string, string> = { volume: '音量', brightness: '亮度', timeout: '息屏秒数',
        restart: '重启', wallpaper: '壁纸', dnd: '勿扰', character: '首选角色' }
      if (labels[d.setting]) return { id: pending.id, text: `设备 ${d.deviceId}  ${labels[d.setting]} ${d.value}`, allow: true }
    }
  }
}

type Task = Record<string, import('node:sqlite').SQLOutputValue>
function taskPage(db: EdenDatabase['connection'], rows: Task[], requested: number,
  approval: (row: Task) => { id: string; text: string; allow: boolean } | undefined) {
  const page = Math.min(requested, Math.max(0, rows.length - 1)), row = rows[page]
  if (!row) return { count: 0, page }
  const running = active.includes(String(row.state))
  const tool = running && db.prepare("SELECT tool_name FROM tool_operations WHERE session_id=? AND turn_id=? AND state='running' ORDER BY created_at DESC LIMIT 1")
    .get(row.session_id!, row.turn_id!)
  const p = running ? approval(row) : undefined
  return { page, count: rows.length, input: row.id, title: Array.from(String(row.title)).slice(0, 48).join(''),
    state: row.state, active: running, tool: tool ? String(tool.tool_name).slice(0, 64) : '',
    seconds: Math.max(0, Math.floor(((running ? Date.now() : Number(row.ended ?? row.created_at)) - Number(row.created_at)) / 1000)),
    permission: p?.id, detail: p?.text, allow: p?.allow ?? false }
}
