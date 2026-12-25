import type { EdenDatabase } from '@eden/store'
import { accountKey, type Account } from './context.ts'

const previous = 'http://127.0.0.1:40011'
const current = 'http://127.0.0.1:40092'

/** Update only the verified account's own connections in its private store.
 * Historical credential proofs remain bound to their original address. */
export function updateLocalConnections(database:EdenDatabase, account:Account, source:string) {
  if (new URL(source).href !== current+'/' || new URL(account.coreBaseUrl).href !== current+'/' ||
    account.key !== accountKey(previous,account.userId)) return
  database.transaction(() => {
    for (const table of ['mon_connections','mon_service_credentials']) {
      database.connection.prepare(`UPDATE ${table} SET core_base_url=?
        WHERE core_base_url IN (?,?) AND session_id IN
        (SELECT session_id FROM session_owners WHERE account_key=?)`)
        .run(current,previous,previous+'/',account.key)
    }
  })
}
