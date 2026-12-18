import type { EdenDatabase } from '@eden/store'
import type { RuntimeTool } from '@eden/runtime-pi'
import type { SkillScope } from '../skills/index.ts'

// A diary entry belongs to a running wake turn. History queries and timers also serve ordinary chats.
export function builtinToolInScope(identity: string, scope: SkillScope) {
  return identity !== 'builtin:write_diary' || (scope.profile === 'self_awake' && scope.sourceChannel === 'internal')
}

const videoTools = new Set(['inspect_video', 'prepare_video', 'read_video_timeline', 'get_video_frames', 'get_video_frame_previews', 'delete_video_job', 'video_context_doctor'])
export function activeChannelTools(database: EdenDatabase, sessionId: string, channel?: string, tools: RuntimeTool[] = []) {
  if (channel !== 'douyin') return []
  const active = database.connection.prepare(`SELECT 1 FROM inputs WHERE session_id=? AND state='running'
    AND json_extract(metadata_json,'$.channelContext.video')=1 LIMIT 1`).get(sessionId)
  return active ? tools.filter(tool => videoTools.has(tool.name)) : []
}
