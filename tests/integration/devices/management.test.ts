import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deviceRoutes } from '../../../src/transport/rpc/device.routes.ts'
import { withAccount, accountKey } from '../../../src/modules/accounts/index.ts'

import { publicRelayProof } from '../../../src/modules/mon/public-relay.ts'

test('custom pairing rejects private networks and URLs carrying credentials or paths', async () => {
  for (const url of [
    'https://127.0.0.1',
    'https://10.0.0.1',
    'https://[::1]',
    'https://[::ffff:7f00:1]',
    'https://[fd00::1]',
    'http://example.org',
    'https://user@example.org',
    'https://example.org/other',
    'https://localhost',
  ]) {
    await assert.rejects(publicRelayProof(url, 'test'), /公网|HTTPS/)
  }
})

const base = 'http://127.0.0.1:40011'
const origin = 'https://relay.example.org'
const account = { coreBaseUrl: base, userId: '7', key: accountKey(base, '7') }
const device = {
  id: 1,
  esp_device_id: 'AA:BB:CC:DD:EE:FF',
  esp_device_name: '电话',
  esp_model: 's3',
  esp_status: 'online',
}
const id = 'ae090a0f-a5ba-4771-b04e-fcfc3b312412'
const routes = deviceRoutes('owner-token')
const call = (method: keyof typeof routes, params: Parameters<(typeof routes)[typeof method]>[0]) =>
  withAccount(account, () => routes[method](params))

test('unauthenticated and arbitrary targets fail before network access', async () => {
  await assert.rejects(routes['devices.hardware.list']({}), /请先登录/)
  await assert.rejects(call('devices.hardware.list', { coreBaseUrl: 'https://other.invalid' }))
  await assert.rejects(call('devices.hardware.unclaim', { id: 1 }))
  await assert.rejects(call('devices.phone.revoke', { id: '../', confirm: true }))
  await assert.rejects(call('devices.hardware.claim', { code: 'bad' }))
})

test('device actions use the connection owner, strip secrets and require confirmation', async (t) => {
  const requests: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    assert.equal(url.origin, base)
    assert.equal(new Headers(init.headers).get('authorization'), 'Token owner-token')
    requests.push(init.method + ' ' + url.pathname)
    if (url.pathname.endsWith('/claim/')) {
      assert.deepEqual(JSON.parse(String(init.body)), { code: 'ABCD-2345' })
      return Response.json(device)
    }
    if (init.method === 'DELETE') return new Response(null, { status: 204 })
    if (init.method === 'GET')
      return Response.json({ results: [{ ...device, provisioning_secret: 'hidden' }], next: null })
    return Response.json({ status: 'unclaimed' })
  })
  assert.deepEqual(await call('devices.hardware.list', {}), [device])
  assert.deepEqual(await call('devices.hardware.claim', { code: 'abcd-2345' }), device)
  await call('devices.hardware.unclaim', { id: 1, confirm: true })
  await call('devices.phone.revoke', { id, confirm: true })
  assert.deepEqual(requests, [
    'GET /api/devices/esp32/devices/',
    'POST /api/devices/esp32/devices/claim/',
    'POST /api/devices/esp32/devices/1/unclaim/',
    'DELETE /api/devices/mobile/' + id + '/',
  ])
})

test('connections retain separate Core credentials when users switch', async (t) => {
  const next = deviceRoutes('second-token')
  const another = { ...account, userId: '8', key: accountKey(base, '8') }
  t.mock.method(globalThis, 'fetch', async (_: URL, init: RequestInit) => {
    const owner = new Headers(init.headers).get('authorization') === 'Token second-token' ? 'second' : 'first'
    return Response.json([{ ...device, owner_name: owner }])
  })
  const result = await Promise.all([
    call('devices.hardware.list', {}),
    withAccount(another, () => next['devices.hardware.list']({})),
  ])
  assert.deepEqual(result, [[{ ...device, owner_name: 'first' }], [{ ...device, owner_name: 'second' }]])
})

test('phone invite requires matching Core and relay proofs and never sends account credentials to relay', async (t) => {
  let matching = false
  let invitations = 0
  const issued = { id, code: 'a'.repeat(43), expires_at: '2030-01-01T00:00:00Z' }
  t.mock.method(globalThis, 'fetch', async (input: URL, init: RequestInit) => {
    const url = new URL(input)
    if (url.pathname.endsWith('relay-settings/')) return Response.json({ origin, phase: 'ready' })
    if (url.pathname.endsWith('relay-proof/')) {
      assert.equal(new Headers(init.headers).has('authorization'), false)
      assert.equal(init.redirect, 'error')
      assert.equal(url.searchParams.get('challenge')?.length, 43)
      return Response.json({ proof: (matching || url.origin === base ? 'a' : 'b').repeat(64) })
    }
    assert.equal(url.href, base + '/api/devices/mobile/')
    invitations++
    return Response.json(issued)
  })
  await assert.rejects(call('devices.phone.invite', { origin: 'https://other.invalid' }))
  await assert.rejects(call('devices.phone.invite', { origin }), /当前 Core/)
  assert.equal(invitations, 0)
  matching = true
  assert.deepEqual(await call('devices.phone.invite', { origin }), { ...issued, server: origin })
  assert.equal(invitations, 1)
})
