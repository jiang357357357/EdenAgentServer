import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { videoStorageLocation } from '../../../src/modules/video/index.ts'
import { videoScopeKey } from '../../../src/modules/video/source.ts'

test('Windows cache paths avoid deep account nesting while retaining account, session and actor isolation', () => {
  const account = path.join('E:/EDEN/Agent/Data/realms/mon/accounts', 'a'.repeat(64), 'storage')
  const other = path.join('E:/EDEN/Agent/Data/realms/mon/accounts', 'b'.repeat(64), 'storage')
  const env = { LOCALAPPDATA: 'C:/Users/Teacher/AppData/Local' }
  const storage = videoStorageLocation(account, 'win32', env), second = videoStorageLocation(other, 'win32', env)
  const key = videoScopeKey('same-session', 'actor', storage.namespace)
  assert.notEqual(key, videoScopeKey('same-session', 'actor', second.namespace))
  assert.notEqual(key, videoScopeKey('other-session', 'actor', storage.namespace))
  assert.notEqual(key, videoScopeKey('same-session', 'other-actor', storage.namespace))
  const nested = path.join(storage.root, key, 'jobs', 'staging', 'c'.repeat(32), 'content-samples', 'frame_000000000123.jpg')
  assert.ok(nested.length < 240); assert.ok(!nested.includes('accounts'))
  assert.deepEqual(videoStorageLocation(account, 'linux', env), { root: path.join(account, 'video-context'), namespace: undefined })
})
