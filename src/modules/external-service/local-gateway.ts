import type { IdentityStore } from '../accounts/index.ts'
import type { Result } from './protocol.ts'

type Gateway = (token:string, method:string, url:URL, body:unknown) => Promise<Result>
const gateways = new WeakMap<IdentityStore, Gateway>()

export function bindLocalGateway(store:IdentityStore, gateway:Gateway) {
  if (gateways.has(store)) throw Error('本机业务网关已绑定')
  gateways.set(store,gateway)
  return () => { if (gateways.get(store) === gateway) gateways.delete(store) }
}

export function localGateway(store:IdentityStore) {
  return gateways.get(store)
}
