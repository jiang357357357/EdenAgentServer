import type { EdenDatabase } from '@eden/store'
import type { RuntimeTool } from '@eden/runtime-pi'

const videoTools = new Set(['inspect_video', 'prepare_video', 'read_video_timeline', 'get_video_frames', 'get_video_frame_previews', 'delete_video_job', 'video_context_doctor'])
export function activeChannelTools(database: EdenDatabase, sessionId: string, channel?: string, tools: RuntimeTool[] = []) {
  if (channel !== 'douyin') return []
  const active = database.connection.prepare(`SELECT 1 FROM inputs WHERE session_id=? AND state='running'
    AND json_extract(metadata_json,'$.channelContext.video')=1 LIMIT 1`).get(sessionId)
  return active ? tools.filter(tool => videoTools.has(tool.name)) : []
}
