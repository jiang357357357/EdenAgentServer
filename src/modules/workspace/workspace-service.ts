import os from 'node:os'
import { open, readdir } from 'node:fs/promises'
import { constants, mkdirSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import type { EdenDatabase } from '@eden/store'
import { WorkspaceRepository } from './workspace-repository.ts'
import { isWorkspaceBackupPath, workspaceRoot, workspaceFile } from './workspace-path.ts'
import { WorkspaceMutationQueue } from './mutation-queue.ts'
import { readWorkspacePage } from './workspace-read-page.ts'
import { WorkspaceLocation, type WorkspaceInfo } from './workspace-location.ts'
import { localFile, localFileTarget } from './local-file-target.ts'

export interface WorkspaceSnapshot { root: string; revision: string }
const mutations = new WorkspaceMutationQueue()

export class WorkspaceService {
  private readonly repository: WorkspaceRepository
  private readonly modelReads: Map<string, Map<string, string>>
  private location: WorkspaceLocation
  private resolutionKey: string

  async readForModel(scope: string, requested: string, offset = 0, limit = 65536, deferHash?: (commit: () => void) => void) {
    const filename = localFile(this.root(), requested)
    return readWorkspacePage(path.dirname(filename), path.basename(filename), offset, limit,
      hash => {
        const commit = () => this.rememberHash(scope, filename, hash)
        if (deferHash) deferHash(commit)
        else commit()
      }, deferHash ? { scope, expected: undefined } : undefined)
  }

  rememberWrite(scope: string, requested: string, content: string) {
    this.rememberHash(scope, localFile(this.root(), requested), createHash('sha256').update(content).digest('hex'))
  }

  private rememberHash(scope: string, filename: string, hash: string): void {
    const reads = this.modelReads.get(scope) ?? new Map<string, string>()
    reads.set(filename, hash)
    this.modelReads.set(scope, reads)
    if (this.modelReads.size > 512) this.modelReads.delete(this.modelReads.keys().next().value!)
  }

  async writeSnapshot(scope: string, requested: string): Promise<string | null> {
    const filename = localFileTarget(this.root(), requested)
    try {
      const known = this.modelReads.get(scope)?.get(filename)
      if (known) return known
      const current = await this.read(filename)
      if (!current.sha256) throw new Error('File is too large to safely replace')
      return current.sha256
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return this.modelReads.get(scope)?.get(filename) ?? null
      throw error
    }
  }
  constructor(private readonly database: EdenDatabase, private readonly protectedRoots: readonly string[], private readonly defaultWorkspaceRoot?: string,
    private readonly sessionId?: string, modelReads?: Map<string, Map<string, string>>) {
    this.modelReads = modelReads ?? new Map()
    this.repository = new WorkspaceRepository(database, sessionId)
    const resolution = this.repository.defaultResolution()
    this.location = new WorkspaceLocation(defaultWorkspaceRoot, resolution)
    this.resolutionKey = JSON.stringify(resolution) ?? ''
    this.repository.initialize(this.location.defaultPath, this.location.provenDefault, this.location.resolution)
    const info = this.info()
    if (info.kind === 'managed' && info.defaultPath && info.status !== 'invalid') {
      this.repository.project(info.path, this.location.resolution)
    }
  }

  forSession(sessionId: string): WorkspaceService {
    if (this.sessionId === sessionId) return this
    return new WorkspaceService(this.database, this.protectedRoots, this.defaultWorkspaceRoot, sessionId, this.modelReads)
  }

  validateExternalRoot(requested: string): string {
    const canonical = workspaceRoot(requested, this.protectedRoots)
    const info = this.location.info({ version: 1, kind: 'external', path: canonical })
    if (info.status !== 'ready') throw new Error(info.error ?? '工作区不可用')
    return canonical
  }

  /** An explicitly bound shared-folder engine retains its directory independently of tab selection. */
  pinned() {
    return this.pin(this.info())
  }

  /** Restore registered background work without selecting or creating a session directory. */
  restorePinned(selection: { kind: 'managed' | 'external'; root: string }) {
    const info = new WorkspaceLocation(this.defaultWorkspaceRoot).info(selection.kind === 'managed'
      ? { version: 1, kind: 'managed', id: 'default' } : { version: 1, kind: 'external', path: selection.root }, selection.root)
    return this.pin(info)
  }

  private pin(info: WorkspaceInfo) {
    if (info.status !== 'ready') throw new Error(info.error ?? 'Workspace is unavailable')
    const root = info.path
    const check = () => {
      if (workspaceRoot(root, this.protectedRoots) !== root) throw new Error('Shared workspace directory was redirected')
      return root
    }
    return {
      info: () => ({ ...info }), root: check,
      mutate: <T>(expected: string, signal: AbortSignal, work: () => Promise<T>) => mutations.run(signal, async () => {
        if (expected !== check()) throw new Error('Shared workspace target changed')
        return work()
      }, { path: root, kind: 'directory' }),
    }
  }

  snapshot(command = false): WorkspaceSnapshot {
    return { root: command ? this.commandRoot() : this.root(), revision: this.repository.revision() }
  }
  selectionSnapshot() { return { path: this.info().path, revision: this.repository.revision() } }

  invalidateSessionSelection(): string {
    const revision = this.repository.bumpSessionRevision()
    this.clearReads()
    return revision
  }

  assertSnapshot(snapshot: WorkspaceSnapshot, command = false): void {
    const current = this.snapshot(command)
    if (snapshot.root !== current.root || snapshot.revision !== current.revision)
      throw new Error('Session workspace changed after permission request')
  }

  info() {
    const resolution = this.repository.defaultResolution()
    const key = JSON.stringify(resolution) ?? ''
    if (key !== this.resolutionKey) {
      this.location = new WorkspaceLocation(this.defaultWorkspaceRoot, resolution)
      this.resolutionKey = key
    }
    return this.location.info(this.repository.selection(), this.repository.read())
  }

  /** Only for optional directory discovery; execution must call root() or commandRoot(). */
  availableRoot(): string {
    const info = this.info()
    return info.status === 'ready' ? info.path : ''
  }

  root(): string {
    const info = this.info()
    if (info.status === 'unselected') throw new Error('Select a workspace first')
    if (info.status !== 'ready') throw new Error(info.error ?? 'Workspace is unavailable')
    return info.path
  }

  /** Search validates this persisted identity inside its deadline-controlled worker, without host filesystem I/O. */
  searchLocation(): { root: string; expectedRoot: string } {
    const selection = this.repository.selection()
    if (!selection) throw new Error('Select a workspace first')
    if (selection.kind === 'external') return { root: selection.path, expectedRoot: selection.path }
    const resolution = this.repository.defaultResolution() ?? this.location.resolution
    if (!this.defaultWorkspaceRoot || !resolution || resolution.configuredPath !== this.defaultWorkspaceRoot)
      throw new Error('Default workspace location is not configured')
    return { root: resolution.configuredPath, expectedRoot: resolution.canonicalPath }
  }

  commandRoot(): string {
    return this.info().status === 'unselected' ? workspaceRoot(os.homedir(), []) : this.root()
  }

  async mutateCommand<T>(root: string, signal: AbortSignal, work: () => Promise<T>, snapshot?: WorkspaceSnapshot): Promise<T> {
    return mutations.run(signal, async () => {
      if (this.commandRoot() !== root) throw new Error('Workspace changed after permission request')
      if (snapshot) this.assertSnapshot(snapshot, true)
      return work()
    }, { path: root, kind: 'directory' })
  }

  switch(root: string) {
    this.repository.assertSelectable()
    const canonical = workspaceRoot(root, this.protectedRoots)
    this.repository.set(canonical)
    this.clearReads()
    return { currentPath: canonical, pendingPath: null, pendingSessionId: null, requestedAt: null, updatedAt: Date.now() }
  }

  useDefault() {
    this.repository.assertSelectable()
    const selection = { version: 1, kind: 'managed', id: 'default' } as const
    let location = new WorkspaceLocation(this.defaultWorkspaceRoot)
    let info = location.info(selection)
    if (info.status === 'missing' && this.defaultWorkspaceRoot) {
      // Only an explicit recovery action may recreate the leaf, never missing ancestors.
      mkdirSync(this.defaultWorkspaceRoot, { mode: 0o700 })
      location = new WorkspaceLocation(this.defaultWorkspaceRoot)
      info = location.info(selection)
    }
    if (info.status !== 'ready') throw new Error(info.error ?? 'Default workspace is unavailable')
    this.repository.select(selection, info.path, location.resolution)
    this.clearReads()
    return { currentPath: info.path, pendingPath: null, pendingSessionId: null, requestedAt: null, updatedAt: Date.now() }
  }

  async mutate<T>(root: string, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    return mutations.run(signal, async () => {
      if (this.root() !== root) throw new Error('Workspace changed after permission request')
      return work()
    }, { path: root, kind: 'directory' })
  }

  async mutateFile<T>(snapshot: WorkspaceSnapshot, requested: string, signal: AbortSignal, work: () => Promise<T>,
    approvedTarget = localFileTarget(snapshot.root, requested)): Promise<T> {
    this.assertSnapshot(snapshot)
    return mutations.run(signal, async () => {
      this.assertSnapshot(snapshot)
      if (localFileTarget(snapshot.root, requested) !== approvedTarget) throw new Error('File target changed after permission request')
      return work()
    }, { path: approvedTarget, kind: 'file' })
  }

  private clearReads(): void {
    if (!this.sessionId) { this.modelReads.clear(); return }
    for (const scope of this.modelReads.keys()) if (scope.startsWith(JSON.stringify([this.sessionId]).slice(0, -1) + ',')) this.modelReads.delete(scope)
  }

  async list(requested: string) {
    const root = this.root()
    const filename = workspaceFile(root, requested)
    if (isWorkspaceBackupPath(path.relative(root, filename))) throw new Error('恢复目录不参与工作区浏览')
    const entries = await readdir(filename, { withFileTypes: true })
    const visible = entries.filter(entry => !isWorkspaceBackupPath(entry.name) && (entry.isFile() || entry.isDirectory()))
    if (visible.length > 5000) throw new Error('Directory exceeds 5000 entries; choose a narrower directory')
    return { root, path: filename, entries: visible.map(entry => ({ name: entry.name, path: path.join(filename, entry.name), type: entry.isDirectory() ? 'directory' : 'file' })) }
  }

  async readPage(requested: string, offset: number, revision?: string) {
    const snapshot = this.snapshot()
    const result = await readWorkspacePage(snapshot.root, requested, offset, 256 * 1024, undefined,
      { scope: snapshot.revision, expected: revision })
    this.assertSnapshot(snapshot)
    return result
  }

  async read(requested: string, promptIfLarge = false) {
    const root = this.root()
    const filename = localFile(root, requested)
    const file = await open(filename, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const stat = await file.stat()
      if (!stat.isFile()) throw new Error('Workspace path is not a regular file')
      const limit = 1024 * 1024
      const metadata = { name: path.basename(filename), path: filename, size: stat.size }
      if (promptIfLarge && stat.size > limit) return {
        ...metadata, requiresConfirmation: true as const, truncated: true, binary: false, content: '', sha256: null,
      }
      const buffer = Buffer.alloc(Math.min(stat.size, limit))
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      const content = buffer.subarray(0, bytesRead)
      let decoded = ''
      let binary = content.includes(0)
      if (!binary) {
        try { decoded = new TextDecoder('utf-8', { fatal: true }).decode(content) }
        catch { binary = true }
      }
      return { ...metadata, binary,
        truncated: stat.size > bytesRead, content: binary ? '' : decoded,
        sha256: stat.size === bytesRead ? createHash('sha256').update(content).digest('hex') : null,
        ...(content[0] === 0xef && content[1] === 0xbb && content[2] === 0xbf ? { utf8Bom: true } : {}) }
    } finally { await file.close() }
  }
}
