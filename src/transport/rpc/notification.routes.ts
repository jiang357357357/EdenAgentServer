import type { SessionService } from '../../modules/sessions/index.ts'
import { ReminderReplies } from '../../modules/notifications/replies.ts'
import type { NotificationInbox } from '../../modules/notifications/inbox.ts'
import { rpcMethods, type JsonValue } from '@eden/api'
import type { DesktopReminderRepository } from '../../modules/notifications/index.ts'
import { contractHandler } from './contract-handler.ts'
export function notificationRoutes(repository: DesktopReminderRepository, inbox: NotificationInbox, sessions: SessionService): Record<string, (params: JsonValue) => Promise<JsonValue>> {
  const replies = new ReminderReplies(repository, sessions)
  return {
    'desktop.reminder.reply': contractHandler(rpcMethods['desktop.reminder.reply'], input => replies.send(input)),
    'desktop.reminder.progress': contractHandler(rpcMethods['desktop.reminder.progress'], input => replies.progress(input)),
    'inbox.list': contractHandler(rpcMethods['inbox.list'], input => inbox.list(input)),
    'inbox.read': contractHandler(rpcMethods['inbox.read'], input => inbox.read(input)),
    'desktop.reminder.list': contractHandler(rpcMethods['desktop.reminder.list'], input => repository.list(input)),
    'desktop.reminder.displayed': contractHandler(rpcMethods['desktop.reminder.displayed'], input => repository.transition(input.id, 'displayed')),
    'desktop.reminder.close': contractHandler(rpcMethods['desktop.reminder.close'], input => repository.transition(input.id, 'closed')),
  }
}
