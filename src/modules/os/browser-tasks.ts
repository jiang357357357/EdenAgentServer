import { existsSync } from 'node:fs'
import { hasCoreTasks } from '@eden/store'
import type { OsConfig, State } from './contracts.ts'
import { SemanticMemos } from './semantic-memos.ts'

function dispatch(memos: SemanticMemos, name: string, input: State) {
  switch (name) {
    case 'memo_create': return memos.public(memos.create(input))
    case 'memo_update': return memos.public(memos.update(input.task_id, input))
    case 'memo_complete': return memos.public(memos.complete(input.task_id))
    case 'memo_delete': return { deleted: memos.delete(input.task_id) }
    case 'memo_list': return memos.list(input).map(value => memos.public(value))
    default: throw Error('未知浏览器任务操作')
  }
}

export class BrowserTasks {
  private readonly legacy?: SemanticMemos
  private readonly store?: OsConfig['identityStore']

  constructor(config: OsConfig) {
    if (config.identityStore?.readOnly(hasCoreTasks)) {
      if (existsSync(config.databasePath)) throw Error('业务库与独立任务库同时存在，拒绝分叉写入')
      this.store = config.identityStore
    } else this.legacy = new SemanticMemos(config.databasePath)
  }

  call(name: string, input: State) {
    if (this.legacy) return dispatch(this.legacy, name, input)
    if (!this.store) throw Error('浏览器任务库不可用')
    return this.store.transaction(db => {
      if (!hasCoreTasks(db)) throw Error('业务库缺少浏览器任务迁移标记')
      return dispatch(new SemanticMemos(db), name, input)
    })
  }

  close() { this.legacy?.close() }
}
