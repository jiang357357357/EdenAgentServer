import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { EdenDatabase } from '@eden/store'
import { CommandService } from '../../../src/modules/commands/index.ts'
import { SessionRepository } from '../../../src/modules/sessions/index.ts'
import { PermissionService } from '../../../src/modules/permissions/index.ts'
import { WorkspaceService, workspaceTools } from '../../../src/modules/workspace/index.ts'

test('environment diagnostics use the normal approval path and timeouts have unknown outcome', async t => {
  const db = new EdenDatabase(':memory:', 'local')
  const dir = await mkdtemp(path.join(os.tmpdir(), 'eden-terminal-probe-'))
  t.after(async () => {
    db.close()
    if (path.dirname(path.resolve(dir)) !== path.resolve(os.tmpdir())) throw new Error('Unexpected terminal fixture path')
    await rm(dir, { recursive: true, force: true })
  })
  const sessions = new SessionRepository(db, 'local')
  const session = sessions.create('terminal')
  const workspace = new WorkspaceService(db, [dir])
  const permissions = new PermissionService(db, sessions.events)
  const commands = new CommandService(db, [], undefined, { deviceSettingsPath: path.join(dir, 'device.json') })
  const tool = workspaceTools(workspace, permissions, session.id, session.id, commands).find(value => value.name === 'exec_command')!
  const invoke = (callId: string, params: Record<string, unknown>) =>
    tool.execute(params, { callId, signal: new AbortController().signal })
  await assert.rejects(invoke('empty', {}), /exactly one/)
  await assert.rejects(invoke('both', { command: 'unused', checkEnvironment: 'local' }), /exactly one/)
  await assert.rejects(invoke('wrong-shell', { command: 'unused', wslLogin: true }), /WSL/)
  assert.equal(permissions.list().length, 0)
  const local = invoke('inspect', { checkEnvironment: 'local' })
  const request = permissions.list().find(item => item.state === 'pending')!
  assert.equal(request.capability, 'command.execute')
  assert.match(JSON.stringify(request.details), /playwright/)
  assert.doesNotMatch(JSON.stringify(request.details), /registry\.npmjs\.org/)
  permissions.resolve(request.id, true)
  const result = await local
  assert.equal(tool.outcome!(result), 'completed')
  assert.match(JSON.stringify(result), /proxy env/)
  const command = process.platform === 'win32' ? "Write-Output 'ready'; Start-Sleep -Seconds 9" : 'echo ready; sleep 9'
  const slow = invoke('slow', { command, timeoutSeconds: 2 })
  permissions.resolve(permissions.list().find(item => item.state === 'pending')!.id, true)
  const partial = await slow
  assert.ok(partial && typeof partial === 'object' && !Array.isArray(partial))
  assert.equal(partial.timedOut, true)
  assert.equal(partial.timeoutMs, 2000)
  assert.equal(partial.exitCode, null)
  assert.match(String(partial.stdout), /ready/)
  assert.equal(tool.outcome!(partial), 'unknown')
})
