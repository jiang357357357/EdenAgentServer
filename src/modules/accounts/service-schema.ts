import { verifyBusinessSchema } from './business-schema.ts'
import type { IdentityStore } from './identity-store.ts'

export function verifyServiceSchema(store:IdentityStore) {
  return store.readOnly(db => {
    db.exec('BEGIN')
    return verifyBusinessSchema(db)
  })
}
