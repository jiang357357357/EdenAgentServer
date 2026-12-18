function participantProfile(assistant: unknown): Record<string, unknown> {
  if (!assistant || typeof assistant !== 'object' || Array.isArray(assistant)) throw new Error('Core 角色资料格式无效')
  const value = assistant as Record<string, unknown>
  const id = Number(value.id)
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error('Core 角色 ID 无效')
  const character = value.character && typeof value.character === 'object' && !Array.isArray(value.character)
    ? value.character as Record<string, unknown> : {}
  if (String(character.id) !== String(id)) throw new Error('Core 返回的角色编号不一致')
  return { actorName: String(value.name ?? character.name ?? `角色 ${id}`),
    characterId: id, characterName: String(character.name ?? ''),
    signature: String(character.signature ?? ''), position: 0, profile: value }
}

/** Load only the authenticated user's current assistant, preserving its Core profile for session creation. */
export async function currentParticipant(coreUrl: string, token?: string): Promise<Record<string, unknown>> {
  if (!token) throw new Error('Mon 世界尚未登录')
  const response = await fetch(new URL('/api/agent/characters/current/', coreUrl), {
    headers: { Authorization: `Token ${token}` }, signal: AbortSignal.timeout(15_000),
  })
  if (!response.ok) throw new Error(`读取当前角色失败（HTTP ${response.status}）；请先在 Core 选择角色`)
  return participantProfile(await response.json())
}
