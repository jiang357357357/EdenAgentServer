import type { VoiceSegmentInfo } from '@eden/api'
import type { MobileMessage } from './mobile-messages.ts'

export function withSavedSpeech(messages: MobileMessage[], segments: VoiceSegmentInfo[]) {
  const groups = new Map<string, Map<number, VoiceSegmentInfo[]>>()
  const visible = new Set(messages.filter(message => !message.outgoing && message.sender_event_id).map(message => message.id))
  for (const segment of segments) {
    if (!visible.has(segment.external_message_id)) continue
    let message = groups.get(segment.external_message_id)
    if (!message) groups.set(segment.external_message_id, message = new Map())
    let group = message.get(segment.group_index)
    if (!group) message.set(segment.group_index, group = [])
    group.push(segment)
  }
  return messages.map(message => {
    const eventId = message.sender_event_id
    const saved = groups.get(message.id)
    if (!eventId || !saved || message.outgoing) return message
    const clips = [...saved].sort(([left], [right]) => left - right).flatMap(([, group]) => latestClips(group))
    return { ...message, parts: [...message.parts, ...clips.map(clip => ({
      type: 'speech' as const, asset: clip.audio_blob_id, event_id: eventId, duration_ms: clip.duration_ms,
    }))] }
  })
}

function latestClips(group: VoiceSegmentInfo[]) {
  // Multiple revisions may share a group index. Playback must stay within one revision.
  const latest = group.reduce((newest, segment) => segment.id > newest.id ? segment : newest)
  const clips = group.filter(segment => segment.segment_group_id === latest.segment_group_id)
    .sort((left, right) => left.sequence - right.sequence)
  return clips.every((clip, index) => clip.sequence === index) ? clips : []
}
