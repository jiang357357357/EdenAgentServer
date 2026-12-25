import type { RuntimeTool } from '@eden/runtime-pi'
import type { SessionSourceChannel } from '@eden/api'

const common = new Set(['request_user_input', 'read_attachment', 'list_skills', 'load_skill', 'unload_skill', 'read_skill_file', 'manage_ui_plugins',
  'list_tools', 'load_tools', 'unload_tools', 'search_memories',
  'query_shared_workspace'])
const chat = new Set(['remember_memory', 'create_reminder', 'list_memos', 'list_memos_page', 'list_character_stickers', 'send_character_sticker', 'desktop_list_windows', 'send_qq_file'])
const workspace = new Set(['read_file', 'read_files', 'glob_files', 'read_image', 'list_directory', 'search_files', 'write_file', 'edit_file', 'delete_file', 'rename_file', 'restore_file', 'exec_command'])
const awake = new Set(['write_diary', 'get_self_awake_context', 'set_self_awake_timer', 'create_reminder', 'show_desktop_reminder',
  'list_contact_channels', 'read_recent_conversation', 'read_qq_messages', 'send_qq_message', 'send_external_email',
  'list_esp32_devices', 'control_esp32_device', 'get_esp32_command_status'])
const child = new Set(['send_parent_message', 'read_agent_messages'])

export function defaultTool(tool: RuntimeTool, profile: string, hasWorkspace: boolean, sourceChannel?: SessionSourceChannel): boolean {
  if (tool.source !== 'builtin') return false
  if (tool.name === 'attach_session_file') return hasWorkspace && profile === 'user_chat' && sourceChannel === 'app'
  if (tool.name === 'switch_assistant') return profile === 'user_chat' && sourceChannel === 'app'
  if (profile === 'user_chat' && sourceChannel === 'esp32' &&
    ['list_esp32_devices', 'control_esp32_device', 'get_esp32_command_status', 'desktop_launch', 'desktop_observe', 'desktop_window', 'desktop_click', 'desktop_scroll', 'desktop_key', 'desktop_type'].includes(tool.name)) return true
  if (common.has(tool.name)) return true
  if (hasWorkspace && workspace.has(tool.name)) return true
  if (profile === 'self_awake') return awake.has(tool.name)
  return profile === 'subagent' ? child.has(tool.name) : chat.has(tool.name)
}
