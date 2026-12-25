import type { JsonValue } from '@eden/api'
import type { DirectorParticipant } from './roster.ts'

const everyone = /(?:大家|你们|所有人|全员|各位|每个人|两位|每位|其他人|其余人).{0,12}(?:都说|都来|都回|都发言|各自|分别|轮流|依次|各说|一起回答|说说|发言|表态|介绍一下)|\b(?:both reply|both of you|everyone respond|all of you|each of you)\b/iu

function locations(text: string, roster: DirectorParticipant[]) {
  const lower = text.toLowerCase()
  const matches = roster.flatMap(actor => [actor.actorName, actor.characterName].flatMap(name => {
    if (!name) return []
    const alias = name.toLowerCase()
    const hits = []
    let offset = 0
    while (offset < lower.length) {
      const index = lower.indexOf(alias, offset)
      if (index < 0) break
      offset = index + alias.length
      if (/^[a-z0-9_]+$/i.test(alias) && (/[a-z0-9_]/i.test(lower[index - 1] ?? '') || /[a-z0-9_]/i.test(lower[offset] ?? ''))) continue
      hits.push({ actor, index, end: offset })
      if (hits.length >= roster.length) break
    }
    return hits
  })).sort((a, b) => a.index - b.index || b.end - a.end)
  let end = -1
  return matches.filter(match => {
    if (match.index < end) return false
    end = match.end
    return true
  })
}

const silent = /^(?:请|你|先|暂时|都|就|这次|这条消息|这一?轮|保持|一下|直接|可以|再)*(?:(?:不必|不需要|不用|不要|别|无需|禁止|不许)(?:再|先|来|做出|给出|作)?(?:回答|回复|回应|发言|说话|出声|参与|插话|接话|回话|接着说|说了|回了|说(?=$|[，,。！？!?；;\s])|回(?=$|[，,。！？!?；;\s]))|(?:安静|沉默)(?=$|一下|[，,。！？!?；;\s])|闭嘴)/u
const address = /^(?:请|来|你|说说|回答(?!了|过)|回复(?!了|过)|发言(?!了|过)|介绍(?!了|过)|讲讲|帮我|怎么看|觉得呢|呢|你好|早安|在吗|晚安|下午好|晚上好|早上好|中午好|上午好|先说|说一下|各自|分别|一起|轮流|依次)/u
const invite = /(?:^|[，,。！？!?；;：:\s])(?:只|仅|就|只需要|只要|仅限)?(?:请|让|由|叫|需要|要|给)?\s*[@＠]?$/u
const exclusive = /(?:只|仅|就)(?:请|让|由|需要|要|限)?\s*[@＠]?$/u
const one = /(?:只(?:需(?:要)?|要|让|请|限)?|找|来)(?:一|1)(?:个|位)?(?:人|角色|成员)(?:来)?(?:说|答|回|发言|参与)|(?:一|1)(?:个|位)?人(?:回答|回复|说话|发言)(?:就好|即可|就行)/u
const boundary = /[，,。！？!?；;：:\n]/u

function instructions(text: string, roster: DirectorParticipant[]) {
  const source = text.replace(/```[\s\S]*?```|`[^`\n]*`|“[^”]*”|「[^」]*」|"[^"\n]*"/gu, '…')
  const hits = locations(source, roster)
  const blocked = new Set<DirectorParticipant>()
  const explicit = new Set<DirectorParticipant>()
  const only = new Set<DirectorParticipant>()
  const muted = globallyMuted(source, hits)
  for (let i = 0; i < hits.length; i++) {
    const first = hits[i]!
    const group = [first.actor]
    while (i + 1 < hits.length && /^\s*(?:、|和|与|跟|及|,|，|以及|还有)\s*[@＠]?$/u.test(source.slice(hits[i]!.end, hits[i + 1]!.index))) {
      group.push(hits[++i]!.actor)
    }
    const before = source.slice(Math.max(0, first.index - 32), first.index).trimEnd()
    const after = source.slice(hits[i]!.end, hits[i]!.end + 96).trimStart()
    const body = after.replace(/^[，,：:]\s*/u, '')
    const excluded = excludedActor(before, after, body)
    const singled = exclusive.test(before)
    const vocative = isVocative(before, after, body, group.length)
    if (excluded || singled || vocative || /[@＠]$|(?:请|让|叫|由)$/u.test(before)) {
      for (const actor of group) (excluded ? blocked : singled ? only : explicit).add(actor)
    }
  }
  return { blocked, explicit, only, muted, source }
}

export function candidates(roster: DirectorParticipant[], text: string, conversation: JsonValue[]) {
  const { blocked, explicit, only, muted, source } = instructions(text, roster)
  const eligible = roster.filter(actor => !blocked.has(actor))
  const named = [...(only.size ? only : explicit)].filter(actor => !blocked.has(actor))
  const all = everyone.test(source) || (!named.length && (/(?:轮流|依次|分别|各自)(?:说|回答|发言|表态|介绍)/u.test(source)))
  if (only.size || muted) return { required: true, actors: named }
  if (all) return { required: true, actors: [...new Set([...named, ...eligible])], singleReply: one.test(source) }
  if (named.length) return { required: true, actors: named, singleReply: one.test(source) }
  if (blocked.size && !source.split(boundary).some(part => part.trim() && !locations(part, roster).length && !silent.test(part.trim()))) {
    return { required: true, actors: [] }
  }
  const last = conversation.findLast(message => message && typeof message === 'object' && !Array.isArray(message) && message.role === 'assistant')
  const previous = last && typeof last === 'object' && !Array.isArray(last) ? last.actorId : undefined
  const start = (roster.findIndex(actor => String(actor.actorId) === String(previous)) + 1) % roster.length
  const actors = [...roster.slice(start), ...roster.slice(0, start)].filter(actor => !blocked.has(actor))
  return { required: false, actors, singleReply: one.test(source) }
}

// A peer invitation changes priority only. It cannot grant tools or expand the budget.
export function prioritizeInvitation(remaining: DirectorParticipant[], conversation: JsonValue[]) {
  const last = conversation.at(-1)
  if (!last || typeof last !== 'object' || Array.isArray(last) || last.role !== 'assistant' || typeof last.text !== 'string') return
  const invited = instructions(last.text, remaining).explicit.values().next().value
  if (invited) {
    remaining.splice(remaining.indexOf(invited), 1)
    remaining.unshift(invited)
    return invited
  }
}

function globallyMuted(source: string, hits: ReturnType<typeof locations>) {
  let muted = false
  const endings = new Set(hits.map(hit => hit.end))
  const clauses = source.split(boundary)
  let offset = 0
  for (const [index, clause] of clauses.entries()) {
    const previous = clauses[index - 1]?.trimEnd()
    const local = previous && endings.has(offset - 1 - (clauses[index - 1]!.length - previous.length))
    offset += clause.length + 1
    if (local) continue
    const body = clause.trim().replace(/^(?:这条消息|这条|这次|这轮|现在)?(?:大家|你们|全员|所有人|各位|其他人|其余人|谁)?/u, '')
    if (silent.test(body)) muted = true
  }
  return muted
}

function excludedActor(before: string, after: string, body: string) {
  return silent.test(body) || /(?:别|不要|不用|不需要)(?:请|让|叫)$/u.test(before)
      || (/除(?:了)?$/u.test(before) && /^(?:以?外|[，,])/u.test(after))
}

function isVocative(before: string, after: string, body: string, count: number) {
  return invite.test(before) && (!after || boundary.test(after[0]!) || address.test(body) || count > 1)
}

