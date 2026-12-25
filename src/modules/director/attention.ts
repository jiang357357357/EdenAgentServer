import { setTimeout as sleep } from 'node:timers/promises'
import type { JsonValue } from '@eden/api'
import { prioritizeInvitation } from './addressing.ts'
import type { ParticipationContext } from './participation.ts'
import type { DirectorParticipant as Actor } from './roster.ts'

// Reserve one look per eligible member. Additional planning never grows with a chain of invitations.
export const planningBudget = (size: number) => size + 6
type Trigger = ParticipationContext['trigger']

function recentActivity(messages: JsonValue[]) {
  const activity = new Map<string, number>()
  for (const [index, message] of messages.slice(-16).reverse().entries()) {
    if (!message || typeof message !== 'object' || Array.isArray(message) || message.role !== 'assistant') continue
    const id = String(message.actorId)
    activity.set(id, (activity.get(id) ?? 0) + 1 / (index + 1))
  }
  return activity
}

export class Attention {
  private readonly ready: Actor[]
  private readonly seen = new Set<Actor>()
  private readonly delayed = new Map<Actor, number>()
  private readonly waited = new Set<Actor>()
  private readonly following = new Set<Actor>()
  private readonly replies = new Map<Actor, number>()
  private readonly triggers = new Map<Actor, Trigger>()
  private readonly frequency = new Map<Actor, number>()
  private extra: number

  constructor(private readonly actors: Actor[], messages: JsonValue[], private readonly random = Math.random) {
    this.extra = planningBudget(actors.length) - actors.length
    const activity = recentActivity(messages)
    // Weighted ordering without replacement. Frequent speakers usually look later, never lose eligibility.
    this.ready = actors.map(actor => {
      const frequency = 1 / (1 + (activity.get(String(actor.actorId)) ?? 0))
      this.frequency.set(actor, frequency)
      return { actor, score: random() ** (1 / frequency) }
    }).sort((a, b) => b.score - a.score).map(entry => entry.actor)
  }

  private enqueue(actor: Actor, trigger: Trigger) {
    this.delayed.delete(actor)
    this.following.delete(actor)
    const index = this.ready.indexOf(actor)
    if (index >= 0) this.ready.splice(index, 1)
    if (trigger === 'invitation') this.ready.unshift(actor)
    else this.ready.push(actor)
    this.triggers.set(actor, trigger)
  }

  afterReply(speaker: Actor, messages: JsonValue[]) {
    this.replies.set(speaker, (this.replies.get(speaker) ?? 0) + 1)
    for (const actor of [...this.delayed.keys(), ...this.following]) {
      if (actor !== speaker) this.enqueue(actor, 'peer')
    }
    const invited = prioritizeInvitation(this.actors.filter(actor => actor !== speaker), messages)
    if (invited) this.enqueue(invited, 'invitation')
  }

  defer(actor: Actor, seconds: number) {
    if (this.waited.has(actor)) return
    this.waited.add(actor)
    this.delayed.set(actor, Date.now() + seconds * 1000)
  }

  follow(actor: Actor) { this.following.add(actor) }

  private async wake(signal: AbortSignal) {
    const remaining = Math.min(...this.delayed.values()) - Date.now()
    if (remaining > 0) {
      await sleep(Math.min(remaining, 100), undefined, { signal })
      return
    }
    for (const [actor, deadline] of this.delayed) if (deadline <= Date.now()) this.enqueue(actor, 'timer')
  }

  private hasCandidates() {
    return this.ready.length > 0 || (this.delayed.size > 0 && this.extra > 0)
  }

  async next(signal: AbortSignal, queued: () => boolean, count: number) {
    while (this.hasCandidates()) {
      signal.throwIfAborted()
      if ((count || this.seen.size) && queued()) return
      if (!this.ready.length) {
        await this.wake(signal)
        continue
      }
      const actor = this.ready.shift()!
      // Sample optional background attention only. Never drop a pending invitation or a requested wake-up.
      if (count && !this.triggers.has(actor) && this.random() >= this.frequency.get(actor)! ** 2) continue
      if (this.seen.has(actor)) {
        if (!this.extra) continue
        this.extra--
      }
      this.seen.add(actor)
      const trigger: Trigger = this.triggers.get(actor) ?? (count ? 'peer' : 'user')
      this.triggers.delete(actor)
      return { actor, trigger, ownReplies: this.replies.get(actor) ?? 0 }
    }
  }
}
