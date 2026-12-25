import { rpcMethods, type JsonValue } from '@eden/api'
import type { MemoRepository, MemoNotifications } from '../../modules/memos/index.ts'
import { contractHandler } from './contract-handler.ts'
export function memoRoutes(memos: MemoRepository, notifications: MemoNotifications): Record<string, (params: JsonValue) => Promise<JsonValue>> {
  return {
    'memo.read': contractHandler(rpcMethods['memo.read'], input => memos.read(input.id)),
    'memo.notification.inbox': contractHandler(rpcMethods['memo.notification.inbox'], input => notifications.inbox(input.limit)),
    'memo.notification.acknowledgeAll': contractHandler(rpcMethods['memo.notification.acknowledgeAll'], input => notifications.acknowledgeAll(input.through)),
    'memo.notification.list': contractHandler(rpcMethods['memo.notification.list'], input => notifications.list(input.limit)),
    'memo.notification.acknowledge': contractHandler(rpcMethods['memo.notification.acknowledge'], input => notifications.acknowledge(input.id)),
    'memo.list': contractHandler(rpcMethods['memo.list'], input => memos.list(input.limit, input.query)),
    'memo.page': contractHandler(rpcMethods['memo.page'], input => memos.page(input)),
    'memo.create': contractHandler(rpcMethods['memo.create'], input => memos.create(input)),
    'memo.update': contractHandler(rpcMethods['memo.update'], input => memos.update(input.id, input.patch, input.expectedUpdatedAt)),
    'memo.complete': contractHandler(rpcMethods['memo.complete'], input => memos.update(input.id, { status: 'done' })),
    'memo.archive': contractHandler(rpcMethods['memo.archive'], input => memos.update(input.id, { status: 'archived' })),
  }
}
