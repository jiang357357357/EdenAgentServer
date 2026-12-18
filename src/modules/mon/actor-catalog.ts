import type { JsonValue } from '@eden/api'
import { coreIdSchema, participantCharacterId } from './model-schema.ts'
import type { MonCatalogReader } from './model-catalog.ts'

async function batches<T, R>(items: T[], work: (item: T) => Promise<R>) {
  const results: R[] = []
  for (let offset = 0; offset < items.length; offset += 4) {
    results.push(...await Promise.all(items.slice(offset, offset + 4).map(work)))
  }
  return results
}

export async function readActorCatalog(reader: MonCatalogReader, participants: JsonValue[], signal: AbortSignal) {
  if (participants.length > 32) throw new Error('A session supports at most 32 actors')
  const ids = participants.map(participant => coreIdSchema.parse(
    participant && typeof participant === 'object' && !Array.isArray(participant) ? participant.actorId : undefined,
  ))
  if (new Set(ids.map(String)).size !== ids.length) throw new Error('Duplicate actorId in session participants')
  // Existing checkpoints keep their actor keys. Core only accepts the character key.
  const roles = participants.map((participant, index) => ({ actorId: ids[index]!, characterId: participantCharacterId(participant) }))
  const [director, actors] = await Promise.all([
    reader.read(),
    batches(roles, async role => ({ role, ...await reader.read(role.characterId) })),
  ])
  const catalog = { source: 'core', serviceType: 'ai', vendors: director.catalog.vendors,
    character: null, current: null, vision: null, director: director.catalog.current, selectionSource: 'actors',
    options: director.catalog.options.map(option => ({ ...option, selected: false })),
    actors: actors.map(({ role, catalog }) => ({ actorId: role.actorId, actorName: catalog.character.displayName,
      characterId: catalog.character.id, main: catalog.current, vision: catalog.vision })),
  }
  return { catalog, bind: async () => {
    const directorBinding = (await director.bind()).binding
    if (!directorBinding) throw new Error('No active model configured for the session director')
    const results = await batches(actors, async ({ role, bind }) => {
      signal.throwIfAborted()
      const result = await bind()
      if (!result.binding) throw new Error(`No active model configured for actor ${role.actorId}`)
      return { voice: result.voiceBinding, binding: { actorId: role.actorId, characterId: result.catalog.character.id,
        main: result.binding, vision: result.visionBinding } }
    })
    return { directorBinding, bindings: results.map(result => result.binding), voiceBindings: results.map(result => result.voice) }
  } }
}
