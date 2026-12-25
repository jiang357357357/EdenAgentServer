import { createHash } from "node:crypto"
import { mkdirSync, readdirSync, readFileSync, writeFileSync, existsSync, renameSync, lstatSync } from "node:fs"
import path from "node:path"
import { EdenDatabase, accountStorage, agentDatabase } from "@eden/store"
import {
  AccountAuthentication,
  accountKey,
  recoverSessionOwners,
  importAccountPartition,
  withoutAccount,
  type Account,
} from "../modules/accounts/index.ts"
import type { ServerConfig } from "./config.ts"
import { openRuntime, type RuntimeScope } from "./runtime-scope.ts"
import { prepareDefaultWorkspace } from "./default-workspace.ts"
import { logDiagnostic } from "../modules/logging/index.ts"
import {
  AccountStartupError,
  accountStartupFailure,
  startupStage,
  type AccountStartupStage,
} from "./startup-diagnostics.ts"

export class AccountRuntimes {
  private readonly runtimes = new Map<string, Promise<RuntimeScope>>()
  private readonly privateDataRoots: string[] = []
  private readonly failedAccounts = new Set<string>()
  private readonly readyAccounts = new Set<string>()
  private readonly scopes = new Set<RuntimeScope>()
  private closed = false
  private started = false
  private local: RuntimeScope | undefined
  readonly authentication: AccountAuthentication | undefined
  constructor(readonly config: ServerConfig) {
    this.authentication =
      config.origin === "mon"
        ? new AccountAuthentication(config.monIdentity?.coreBaseUrl ?? config.coreBaseUrl ?? "http://127.0.0.1:40011", config.identityStore)
        : undefined
  }
  async start(): Promise<void> {
    if (!this.authentication) {
      this.local = await openRuntime(this.config)
      this.scopes.add(this.local)
      await this.local.start()
      this.started = true
      return
    }
    this.stage("legacy.database")
    if (existsSync(this.config.databasePath)) {
      const legacy = new EdenDatabase(this.config.databasePath, "mon")
      try {
        this.stage("legacy.ownership")
        await recoverSessionOwners(legacy, this.authentication, this.config.monIdentity?.userId)
      } finally {
        legacy.close()
      }
    }
    const directory = path.join(this.config.dataRoot, "accounts")
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const entries = readdirSync(directory, { withFileTypes: true }).filter(
      (entry) => entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name),
    )
    this.privateDataRoots.push(...entries.map((entry) => path.join(directory, entry.name, "storage")))
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
      const filename = path.join(directory, entry.name, "account.json")
      if (!existsSync(filename)) continue
      try {
        const account = JSON.parse(readFileSync(filename, "utf8")) as Account
        const resumed = this.resumeSource(account)
        this.validate(resumed)
        if (this.directoryKey(account) !== entry.name) throw new Error("Persisted account directory identity mismatch")
        await this.get(resumed)
      } catch (error) {
        this.failedAccounts.add(entry.name)
        if (!(error instanceof AccountStartupError)) this.failure("account.resume", entry.name, error)
      }
    }
    if (this.config.monIdentity)
      await this.get(this.serviceAccount()!).catch(() => undefined)
    this.started = true
  }
  serviceAccount(): Account | undefined {
    const identity = this.config.monIdentity
    if (!identity) return undefined
    return {
      key: accountKey(identity.coreBaseUrl, identity.userId),
      userId: identity.userId,
      coreBaseUrl: identity.coreBaseUrl,
    }
  }
  async resolve(token: string): Promise<RuntimeScope> {
    if (!this.authentication) return this.local!
    return this.get(await this.authentication.verify(token))
  }
  async get(account: Account): Promise<RuntimeScope> {
    if (this.closed) throw new Error("Host is closing")
    this.validate(account)
    let pending = this.runtimes.get(account.key)
    if (!pending) {
      pending = withoutAccount(() => this.open(account))
      this.runtimes.set(account.key, pending)
      void pending.catch((error) => {
        const directory = this.directoryKey(account)
        this.failedAccounts.add(directory)
        this.failure("account.resume", directory, error)
        if (this.runtimes.get(account.key) === pending) this.runtimes.delete(account.key)
      })
    }
    return pending
  }
  private resumeSource(account:Account) {
    const active = this.authentication!.coreBaseUrl
    const saved = new URL(account.coreBaseUrl).href
    if (saved === new URL(active).href) return account
    if (!this.config.identityStore || this.config.coreHttpPort !== this.config.port ||
      new URL(active).href !== 'http://127.0.0.1:40092/' || saved !== 'http://127.0.0.1:40011/')
      throw new Error('Persisted account source mismatch')
    return {...account,coreBaseUrl:active}
  }
  private validate(account: Account) {
    if (
      typeof account.userId !== "string" ||
      !account.userId ||
      account.userId.length > 128 ||
      typeof account.coreBaseUrl !== "string" ||
      new URL(account.coreBaseUrl).href !== new URL(this.authentication!.coreBaseUrl).href ||
      account.key !== accountKey(this.authentication!.coreBaseUrl, account.userId) ||
      account.key !== accountKey(account.coreBaseUrl, account.userId)
    )
      throw new Error("Invalid account runtime identity")
  }
  private directoryKey(account: Account) {
    return createHash("sha256").update(account.key).digest("hex")
  }
  private async open(account: Account): Promise<RuntimeScope> {
    const directory = this.directoryKey(account),
      root = path.join(this.config.dataRoot, "accounts", directory),
      dataRoot = accountStorage(root)
    if (!this.privateDataRoots.includes(dataRoot)) this.privateDataRoots.push(dataRoot)
    await this.atStage("account.metadata", directory, () => {
      mkdirSync(root, { recursive: true, mode: 0o700 })
      if (lstatSync(root).isSymbolicLink()) throw new Error("Account directory cannot be redirected")
      const file = path.join(root,"account.json")
      if (existsSync(file)) {
        const saved = this.resumeSource(JSON.parse(readFileSync(file,"utf8")) as Account)
        this.validate(saved)
        if (saved.key !== account.key) throw new Error("Persisted account directory identity mismatch")
      }
    })
    await this.atStage("account.import", directory, () => importAccountPartition(this.config.dataRoot, dataRoot, account))
    const runtime = await this.atStage("account.services", directory, async () => {
      const workspace = path.join(root, "workspace"),
        skills = path.join(root, "skills"),
        metadata = path.join(root, "account.json")
      if (!existsSync(metadata)) prepareDefaultWorkspace(workspace)
      mkdirSync(skills, { recursive: true, mode: 0o700 })
      writeFileSync(metadata + ".tmp", JSON.stringify(account), { mode: 0o600 })
      renameSync(metadata + ".tmp", metadata)
      const service = this.serviceAccount()?.key === account.key
      const config: ServerConfig = {
        ...this.config,
        account,
        dataRoot,
        databasePath: agentDatabase(dataRoot),
        monIdentity: service ? this.config.monIdentity : undefined,
        selfAwakeScheduleFile: service ? this.config.selfAwakeScheduleFile : undefined,
        coreBaseUrl: this.authentication!.coreBaseUrl,
        defaultWorkspaceRoot: workspace,
        privateDataRoots: this.privateDataRoots,
        systemSkillRoots: [skills],
      }
      return openRuntime(config)
    })
    try {
      await this.atStage("account.background", directory, () => runtime.start())
      this.scopes.add(runtime)
      this.readyAccounts.add(account.key)
      this.stage("account.ready", directory)
    } catch (error) {
      this.failedAccounts.add(directory)
      throw error
    }
    this.failedAccounts.delete(directory)
    return runtime
  }
  private async atStage<T>(stage: AccountStartupStage, directory: string, action: () => T | Promise<T>): Promise<T> {
    this.stage(stage, directory)
    try {
      return await action()
    } catch (error) {
      throw new AccountStartupError(stage, error)
    }
  }
  private stage(stage: string, directory?: string): void {
    logDiagnostic(startupStage(this.config.origin, stage, directory))
  }
  private failure(stage: AccountStartupStage | "account.resume", directory: string, error: unknown): void {
    logDiagnostic(accountStartupFailure(this.config.origin, stage, directory, error), "error")
  }
  ready(account?: Account): boolean {
    if (account) return !this.closed && this.readyAccounts.has(account.key)
    return this.started && !this.closed && this.failedAccounts.size === 0
  }
  busy(): number {
    if (!this.started) return 1
    return [...this.scopes].reduce((count, scope) => count + scope.services.sessions.runningCount() + scope.services.jobs.runningCount()
      + Number(scope.services.memoryExtractions.historyRecovery === 'running'), 0)
  }
  defaultRuntime(): RuntimeScope {
    if (!this.local) throw new Error("Mon runtime must be selected by verified account identity")
    return this.local
  }
  async close(): Promise<void> {
    this.closed = true
    const pending = await Promise.allSettled([...this.runtimes.values()])
    const active = pending.flatMap((item) => (item.status === "fulfilled" ? [item.value] : []))
    if (this.local) active.push(this.local)
    const results = await Promise.allSettled(active.map((runtime) => runtime.close()))
    const failures = results.filter((item) => item.status === "rejected")
    if (failures.length)
      throw new AggregateError(
        failures.map((item) => item.reason),
        "Account runtimes did not all close cleanly",
      )
  }
}
