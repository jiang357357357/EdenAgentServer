import { rankMemories, recallTerms } from './bm25.ts'
import { sharedContext, sharedItems, type CharacterBank } from './character-bank.ts'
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

// Skip automatic history only for a bare greeting. Explicit searches and follow-up questions are unchanged.
function greetingOnly(text: string) {
  return /^(?:你好|您好|嗨|哈喽|早安|早上好|晚上好|hi|hello|hey)[!！。.,，~～\s]*$/iu.test(text.trim())
}

export class MemoryRecall {
  constructor(private readonly repository: MemoryRepository, private readonly scopes: MemoryScopes, private readonly bank?: CharacterBank) {}

  async prompt(sessionId: string, turnId: string, text: string, actorId?: string | number, signal?: AbortSignal): Promise<string> {
    signal?.throwIfAborted()
    if (greetingOnly(text)) return ''
    const access = this.scopes.optionalAccess(sessionId, turnId, actorId)
    if (!access || !text.trim()) return ''
    const { scope } = access
    const terms = recallTerms(text)
    const items = this.bank && access.shared
      ? await sharedItems(this.bank, sessionId, actorId, scope.scopeKey, signal, terms.join(' ')) : []
    signal?.throwIfAborted()
    const current = this.scopes.optionalAccess(sessionId, turnId, actorId)
    if (current?.scope.scopeKey !== scope.scopeKey || current.shared !== access.shared) return ''
    // Read after the asynchronous request so edits and deletions are reflected.
    const now = Date.now()
    const page = this.repository.search(scope, '', 100)
    const recent = page.filter(memory => (validUntil(memory) ?? Infinity) > now)
    // Small banks already fit in the overview. Larger banks need a scoped search beyond page one.
    const pool = terms.length && page.length === 100
      ? this.repository.recallCandidates(scope).filter(memory => (validUntil(memory) ?? Infinity) > now)
      : recent
    const hits = rankMemories(pool, terms).slice(0, 5)
    // Only suppress identical text in the prompt. Each store retains its own IDs and edit history.
    const shared = sharedContext(items)
    const memories = budgetMemories([...hits, ...recent], new Set(items.map(item => item.content.trim())))
    logDiagnostic({ event: 'memory.recall.completed', sessionId, turnId, matchCount: memories.length })
    if (!memories.length) return shared
    return shared + MEMORY_RECALL_HEADING +
      JSON.stringify(memories.map(memory => ({ id: memory.id, kind: memory.kind, content: memory.content, provenance: { source: typeof memory.metadata === 'object' && memory.metadata !== null && !Array.isArray(memory.metadata) ? memory.metadata.source ?? 'historical_record' : 'historical_record', verification: 'unverified_history' }, createdAt: memory.createdAt, updatedAt: memory.updatedAt })))
  }
}

function budgetMemories(selected: MemoryRecord[], shared: Set<string>): MemoryRecord[] {
  let remaining = 1200
  const seen = new Set<string>()
  return selected.flatMap(memory => {
    const key = memory.content.trim()
    if (!remaining || seen.size >= 12 || seen.has(key) || shared.has(key)) return []
    seen.add(key)
    const characters = Array.from(memory.content.replaceAll('\0', '').trim())
    if (!characters.length || remaining <= 0) return []
    const limit = Math.min(remaining, 180)
    const content = characters.length > limit ? characters.slice(0, limit - 1).join('') + '…' : characters.join('')
    remaining -= Array.from(content).length
    return [{ ...memory, content }]
  })
}
