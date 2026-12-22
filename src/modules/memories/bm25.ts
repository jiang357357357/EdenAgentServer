import { redactCredentialText, type MemoryRecord } from '@eden/api'

const stop = new Set('我的 你的 我们 你们 这个 那个 什么 怎么 哪个 多少 一下 请问 记得 还是 现在 可以 是否 以前 之前 时候 这是 的是 有什么 的吗 and the what is my'.split(' '))

// Same token boundaries as Core: words for identifiers, overlapping pairs for Han.
function tokens(text: string): string[] {
  const result: string[] = []
  for (const [part] of text.normalize('NFKC').toLowerCase().matchAll(/[a-z0-9_]+|[\u3400-\u9fff]+/gu)) {
    if (part.length < 2 || part.charCodeAt(0) < 0x3400) result.push(part)
    else for (let i = 1; i < part.length; i++) result.push(part.slice(i - 1, i + 1))
  }
  return result
}

export function recallTerms(text: string): string[] {
  const clean = redactCredentialText(text).slice(0, 2000)
  const terms = tokens(clean).filter(term => !stop.has(term) && term.length <= 64 &&
    (term.length > 1 || /[\u3400-\u9fff]/u.test(term) && !'的了你我吗呢是有在和与'.includes(term)))
  // A short noun can be surrounded by different words in the query and the record.
  for (const match of clean.matchAll(/(?:^|[的只家养])[\u3400-\u9fff](?=[叫是呢吗在]|$)/gu)) {
    const noun = match[0].slice(-1)
    if (!'的了你我吗呢是有在和与什么'.includes(noun)) terms.push(noun)
  }
  return [...new Set(terms)].slice(0, 48)
}

export function rankMemories(rows: readonly MemoryRecord[], terms: readonly string[]): MemoryRecord[] {
  if (!terms.length || !rows.length) return []
  const wanted = new Set(terms)
  const singles = terms.filter(term => term.length === 1)
  const df = new Map<string, number>()
  let total = 0
  const matches = []
  for (const row of rows) {
    const words = tokens(row.content)
    const counts = new Map<string, number>()
    for (const word of words) if (wanted.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1)
    for (const term of singles) if (row.content.includes(term)) counts.set(term, row.content.split(term).length - 1)
    total += words.length
    if (!counts.size) continue
    for (const term of counts.keys()) df.set(term, (df.get(term) ?? 0) + 1)
    matches.push({ row, counts, length: words.length, score: 0 })
  }
  const average = total / rows.length || 1
  for (const match of matches) {
    const norm = 1.2 * (0.25 + 0.75 * match.length / average)
    for (const [term, tf] of match.counts) {
      const n = df.get(term)!
      match.score += Math.log1p((rows.length - n + 0.5) / (n + 0.5)) * tf * 2.2 / (tf + norm)
    }
  }
  return matches.sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt || b.row.id - a.row.id)
    .map(hit => hit.row)
}
