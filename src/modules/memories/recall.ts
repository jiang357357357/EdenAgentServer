import { rankMemories, recallTerms } from './bm25.ts'
import { sharedContext, type CharacterBank } from './character-bank.ts'
import type { MemoryRecord } from '@eden/api'
import type { MemoryRepository } from './repository.ts'
import type { MemoryScopes } from './scope.ts'
import { MEMORY_RECALL_HEADING } from '../../model-prompts/memory.ts'
import { logDiagnostic } from '../logging/index.ts'
import { validUntil } from './retrieval.ts'

/** Keyword search for explicit lookups, independent of model availability. */
export function selectMemories(candidates: readonly MemoryRecord[], query: string): MemoryRecord[] {
  const ranked = rankMemories(candidates, recallTerms(query))
  const selected: MemoryRecord[] = []
  let remaining = 4000
  for (const memory of ranked) {
    if (selected.length >= 5 || remaining <= 0) break
    const characters = Array.from(memory.content.replaceAll('\0', '').trim())
    if (!characters.length) continue
    const limit = Math.min(remaining, 1200)
    const content = characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('')
    remaining -= Array.from(content).length
    selected.push({ ...memory, content })
  }
  return selected
}

export class MemoryRecall {
  constructor(private readonly repository: MemoryRepository, private readonly scopes: MemoryScopes, private readonly bank?: CharacterBank) {}

  async prompt(sessionId: string, turnId: string, text: string, actorId?: string | number, signal?: AbortSignal): Promise<string> {
    const scope = this.scopes.optionalCurrent(sessionId, turnId, actorId)
    if (!scope || !text.trim()) return ''
    const terms = recallTerms(text)
    const shared = this.bank ? await sharedContext(this.bank, sessionId, actorId, scope.scopeKey, signal, terms.join(' ')) : ''
    signal?.throwIfAborted()
    if (JSON.stringify(this.scopes.optionalCurrent(sessionId, turnId, actorId)) !== JSON.stringify(scope)) return ''
    // Read after the asynchronous request so edits and deletions are reflected.
    const now = Date.now()
    const page = this.repository.search(scope, '', 100)
    const recent = page.filter(memory => (validUntil(memory) ?? Infinity) > now)
    // Small banks already fit in the overview. Larger banks need a scoped search beyond page one.
    const pool = terms.length && page.length === 100
      ? this.repository.recallCandidates(scope).filter(memory => (validUntil(memory) ?? Infinity) > now)
      : recent
    const hits = rankMemories(pool, terms).slice(0, 5)
    const memories = budgetMemories([...hits, ...recent])
    logDiagnostic({ event: 'memory.recall.completed', sessionId, turnId, matchCount: memories.length })
    if (!memories.length) return shared
    return shared + MEMORY_RECALL_HEADING +
      JSON.stringify(memories.map(memory => ({ id: memory.id, kind: memory.kind, content: memory.content, provenance: { source: typeof memory.metadata === 'object' && memory.metadata !== null && !Array.isArray(memory.metadata) ? memory.metadata.source ?? 'historical_record' : 'historical_record', verification: 'unverified_history' }, createdAt: memory.createdAt, updatedAt: memory.updatedAt })))
  }
}

function budgetMemories(selected: MemoryRecord[]): MemoryRecord[] {
  let remaining = 1200
  const seen = new Set<string>()
  return selected.flatMap(memory => {
    const key = memory.content.trim()
    if (!remaining || seen.size >= 12 || seen.has(key)) return []
    seen.add(key)
    const characters = Array.from(memory.content.replaceAll('\0', '').trim())
    if (!characters.length || remaining <= 0) return []
    const limit = Math.min(remaining, 180)
    const content = characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('')
    remaining -= Array.from(content).length
    return [{ ...memory, content }]
  })
}
