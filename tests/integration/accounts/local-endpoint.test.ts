import test from 'node:test'
import assert from 'node:assert/strict'
import { EdenDatabase } from '@eden/store'
import { accountKey, updateLocalConnections, withAccount } from '../../../src/modules/accounts/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/session-repository.ts'

test('unified listener keeps old account ownership and updates only its local session connections', t => {
  const db = new EdenDatabase(':memory:','mon')
  t.after(() => db.close())
  const before='http://127.0.0.1:40011', active='http://127.0.0.1:40092', remote='https://example.org'
  const account = (id:string) => ({key:accountKey(active,id),userId:id,coreBaseUrl:active})
  const a=account('1'), b=account('2')
  assert.equal(a.key,JSON.stringify([before+'/','1']))
  assert.notEqual(accountKey(remote,'1'),a.key)
  const sessions = new SessionRepository(db,'mon')
  const create = (owner:typeof a, base:string) => {
    const id = withAccount(owner,()=>sessions.create('history')).id
    db.connection.prepare('INSERT INTO mon_connections VALUES(?,?,?,?)').run(id,base,'fixture',0)
    db.connection.prepare('INSERT INTO mon_service_credentials VALUES(?,?,?)').run(id,base,1)
    return id
  }
  const first=create(a,before), second=create(b,before), other=create(a,remote)
  for (let i=0;i<2;i++) updateLocalConnections(db,a,active)
  for (const table of ['mon_connections','mon_service_credentials']) {
    const read = (id:string) => db.connection.prepare('SELECT core_base_url FROM '+table+' WHERE session_id=?').get(id)?.core_base_url
    assert.equal(read(first),active)
    assert.equal(read(second),before)
    assert.equal(read(other),remote)
  }
})
