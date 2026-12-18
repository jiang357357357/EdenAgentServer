import { createHash } from 'node:crypto'
import type { EdenDatabase } from '@eden/store'
import { currentAccount, SessionOwnership } from '../accounts/index.ts'
import type { SkillScope } from './availability.ts'

export type SaveScope = 'session' | 'project' | 'user' | 'role' | 'channel'
export const temporaryRoot = (sessionId: string) => '@eden/session/' + sessionId

// These values are opaque database keys. Only the trusted session supplies account, role and channel.
export function authoredRoots(database: EdenDatabase, workspace: string, sessionId?: string, audience?: SkillScope) {
  const owners = new SessionOwnership(database)
  if (sessionId) owners.assert(sessionId)
  const account = currentAccount()?.key ?? (sessionId && owners.owner(sessionId))
  const key = (scope: SaveScope, value: string) => '@eden/' + scope + '/' +
    createHash('sha256').update(JSON.stringify([account ?? '', value])).digest('hex')
  const roots = new Map<SaveScope, string>()
  if (sessionId) {
    roots.set('session', temporaryRoot(sessionId))
    if (audience?.owner) roots.set('role', key('role', audience.owner))
    if (audience?.sourceChannel) roots.set('channel', key('channel', audience.sourceChannel))
  }
  if (workspace) roots.set('project', account ? key('project', workspace) : workspace)
  roots.set('user', account ? key('user', '') : '')
  return roots
}
