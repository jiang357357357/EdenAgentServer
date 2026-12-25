import { rpcMethods } from '@eden/api'
import { DeviceManagement } from '../../modules/mon/index.ts'
import { contractHandler } from './contract-handler.ts'

export function deviceRoutes(token: string, store?: import('../../modules/accounts/index.ts').IdentityStore) {
  const devices = new DeviceManagement(token, store)
  return {
    'devices.hardware.list': contractHandler(rpcMethods['devices.hardware.list'], (_, s) => devices.hardware(s)),
    'devices.hardware.claim': contractHandler(rpcMethods['devices.hardware.claim'], (p, s) => devices.claim(p.code, s)),
    'devices.hardware.create': contractHandler(rpcMethods['devices.hardware.create'], (p, s) => devices.create(p, s)),
    'devices.hardware.unclaim': contractHandler(rpcMethods['devices.hardware.unclaim'], (p, s) =>
      devices.unclaim(p.id, s),
    ),
    'devices.phone.list': contractHandler(rpcMethods['devices.phone.list'], (_, s) => devices.phones(s)),
    'devices.phone.invite': contractHandler(rpcMethods['devices.phone.invite'], (p, s) =>
      devices.invite(p.origin, s, p.custom),
    ),
    'devices.phone.revoke': contractHandler(rpcMethods['devices.phone.revoke'], (p, s) => devices.revoke(p.id, s)),
    'devices.relay.read': contractHandler(rpcMethods['devices.relay.read'], (_, s) => devices.relay(s)),
    'devices.relay.set': contractHandler(rpcMethods['devices.relay.set'], (p, s) => devices.configure(p.enabled, s)),
  }
}
