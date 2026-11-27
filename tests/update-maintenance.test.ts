import assert from 'node:assert/strict'
import { test } from 'node:test'
import { request } from 'node:http'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { EdenDatabase } from '@eden/store'
import { recordedModel } from '@eden/runtime-pi/testing'
import { accountKey } from '../src/modules/accounts/index.ts'
import { loadConfig } from '../src/bootstrap/config.ts'
import { startServer } from '../src/bootstrap/container.ts'
import { startMaintenanceServer } from '../src/bootstrap/maintenance-server.ts'
import { writeMaintenance, readMaintenance, markerPath, maintenanceActive } from '../src/modules/maintenance/index.ts'

function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'eden-maintenance-'))
  writeFileSync(path.join(root, '.monconfig'), '[workspace]\nROOT=.\n')
  writeFileSync(path.join(root, '.monworkspace'), '{"modules":[]}')
  const marker = { schemaVersion: 1 as const, root, nonce: 'a'.repeat(64), manifestHash: 'b'.repeat(64), version: '9.1.0' }
  const config = (origin: 'local' | 'mon') => ({ ...loadConfig({ MON_WORKSPACE_ROOT: root, EDEN_AGENT_RUNTIME_ORIGIN: origin,
    EDEN_AGENT_DATA_ROOT: path.join(root, 'Data/Agent/realms', origin), EDEN_AGENT_PORT: '0' }, root), os: undefined })
  return { root, marker, config, close() { assert.equal(path.dirname(root), tmpdir()); rmSync(root, { recursive: true, force: true }) } }
}
const pause = (milliseconds: number) => new Promise(resolve => setTimeout(resolve, milliseconds))

test('real host refuses unauthenticated or busy maintenance, then gates business once admitted', async () => {
  const f = fixture(), config = f.config('local'), server = await startServer(config)
  const prepare = (token = config.token) => fetch(`http://127.0.0.1:${server.port}/update/prepare`, {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(f.marker) })
  let pending: ReturnType<typeof request> | undefined
  try {
    assert.equal((await prepare('wrong')).status, 403)
    assert.equal(existsSync(markerPath(f.root)), false)
    pending = request(`http://127.0.0.1:${server.port}/blobs`, { method: 'POST', headers: {
      authorization: `Bearer ${config.token}`, 'content-type': 'text/plain', 'content-length': '32' } })
    pending.on('error', () => undefined); pending.write('pending')
    await pause(100)
    assert.equal((await prepare()).status, 409)
    assert.equal(existsSync(markerPath(f.root)), false)
    pending.destroy(); await pause(100)
    const admitted = await prepare(); assert.equal(admitted.status, 200)
    assert.equal((await admitted.json() as { nonce: string }).nonce, f.marker.nonce)
    assert.equal(readMaintenance(f.root)?.nonce, f.marker.nonce)
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/blobs`, { method: 'POST' })).status, 503)
    assert.throws(() => server.sessions.start('nonexistent', 'should be blocked'), /维护/)
    unlinkSync(markerPath(f.root))
  } finally { pending?.destroy(); await server.close(); f.close() }
})

test('real maintenance host migrates the store and constructs services without starting business listeners', async () => {
  const f = fixture(), databasePath = path.join(f.root, 'Data/Agent/realms/local/eden-agent.db')
  mkdirSync(path.dirname(databasePath), { recursive: true }); const before = new EdenDatabase(databasePath, 'local'); before.close()
  writeMaintenance(f.root, f.marker)
  const readyFile = path.join(f.root, '.run/update/maintenance-agent.json'), previous = process.env.EDEN_UPDATE_READY_FILE
  process.env.EDEN_UPDATE_READY_FILE = readyFile
  let server: Awaited<ReturnType<typeof startMaintenanceServer>> | undefined
  try {
    server = await startMaintenanceServer(f.config('mon'))
    const report = await (await fetch(`http://127.0.0.1:${server.port}/readyz`)).json() as Record<string, any>
    assert.equal(report.pid, process.pid); assert.equal(report.nonce, f.marker.nonce)
    assert.deepEqual(report.checks, { database: true, serviceConstruction: true, businessStarted: false })
    assert.equal((await fetch(`http://127.0.0.1:${server.port}/rpc`)).status, 503)
    assert.equal(existsSync(readyFile), true)
  } finally {
    await server?.close()
    if (previous === undefined) delete process.env.EDEN_UPDATE_READY_FILE; else process.env.EDEN_UPDATE_READY_FILE = previous
    f.close()
  }
})

test('maintenance markers cannot switch installation or overwrite another transaction', () => {
  const f = fixture()
  try {
    assert.throws(() => writeMaintenance(f.root, { ...f.marker, root: tmpdir() }), /不属于/)
    writeMaintenance(f.root, f.marker)
    assert.throws(() => writeMaintenance(f.root, { ...f.marker, nonce: 'c'.repeat(64) }), /其他/)
    assert.equal(readMaintenance(f.root)?.nonce, f.marker.nonce)
  } finally { f.close() }
})

test('an actual running turn blocks maintenance until the turn finishes', async () => {
  const f = fixture(), model = await recordedModel([{ wait: true }]), config = { ...f.config('local'), model: model.config }
  const server = await startServer(config)
  try {
    const session = server.sessions.repository.create('Synthetic running turn', [], null)
    server.sessions.start(session.id, 'Wait for the synthetic response')
    const deadline = Date.now() + 20000
    while (!model.requests.length) { if (Date.now() > deadline) throw new Error('Synthetic turn startup timeout'); await pause(25) }
    const prepare = () => fetch(`http://127.0.0.1:${server.port}/update/prepare`, { method: 'POST',
      headers: { authorization: `Bearer ${config.token}` }, body: JSON.stringify(f.marker) })
    assert.equal((await prepare()).status, 409)
    assert.equal(existsSync(markerPath(f.root)), false)
    model.releaseWaiting(); await server.sessions.waitForIdle(session.id)
    assert.equal((await prepare()).status, 200)
    unlinkSync(markerPath(f.root))
  } finally { model.releaseWaiting(); await server.close(); await model.close(); f.close() }
})

test('an unfinished journal blocks startup even if the maintenance marker is missing', () => {
  const f = fixture()
  try {
    const journal = path.join(f.root, '.run/update/journal.json'); mkdirSync(path.dirname(journal), { recursive: true })
    writeFileSync(journal, '{"phase":"validating"}')
    assert.throws(() => readMaintenance(f.root), /标记缺失/); assert.equal(maintenanceActive(f.root), true)
    for (const phase of ['committed', 'restoring_services', 'complete', 'restored', 'start_failed']) {
      writeFileSync(journal, JSON.stringify({ phase }))
      assert.equal(readMaintenance(f.root), undefined); assert.equal(maintenanceActive(f.root), false)
    }
  } finally { f.close() }
})

test('ordinary maintenance startup cannot mutate databases without the installer receipt', async () => {
  const f = fixture(), previous = process.env.EDEN_UPDATE_READY_FILE
  delete process.env.EDEN_UPDATE_READY_FILE
  try {
    writeMaintenance(f.root, f.marker)
    await assert.rejects(startMaintenanceServer(f.config('mon')), /回执路径/)
    assert.equal(existsSync(path.join(f.root, 'Data/Agent')), false)
  } finally {
    if (previous === undefined) delete process.env.EDEN_UPDATE_READY_FILE; else process.env.EDEN_UPDATE_READY_FILE = previous
    f.close()
  }
})

test('maintenance migrates a persisted account and binds its real storage identity without starting it', async () => {
  const f = fixture(), previous = process.env.EDEN_UPDATE_READY_FILE
  const account = { key: accountKey('http://127.0.0.1:1', '101'), userId: '101', coreBaseUrl: 'http://127.0.0.1:1' }
  const directory = path.join(f.root, 'Data/Agent/realms/mon/accounts', createHash('sha256').update(account.key).digest('hex'))
  mkdirSync(path.join(directory, 'storage'), { recursive: true }); mkdirSync(path.join(directory, 'workspace'))
  writeFileSync(path.join(directory, 'account.json'), JSON.stringify(account))
  writeFileSync(path.join(directory, 'storage/eden-agent.db'), '')
  writeMaintenance(f.root, f.marker); process.env.EDEN_UPDATE_READY_FILE = path.join(f.root, '.run/update/maintenance-agent.json')
  let server: Awaited<ReturnType<typeof startMaintenanceServer>> | undefined
  try {
    server = await startMaintenanceServer({ ...f.config('mon'), coreBaseUrl: account.coreBaseUrl })
    await server.close(); server = undefined
    const database = new EdenDatabase(path.join(directory, 'storage/eden-agent.db'), 'mon')
    try { assert.equal(database.connection.prepare("SELECT value FROM realm_meta WHERE key='account_key'").get()?.value, account.key) }
    finally { database.close() }
  } finally {
    await server?.close()
    if (previous === undefined) delete process.env.EDEN_UPDATE_READY_FILE; else process.env.EDEN_UPDATE_READY_FILE = previous
    f.close()
  }
})
