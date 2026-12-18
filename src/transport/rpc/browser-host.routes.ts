import { browserHostRpcMethods } from '@eden/api'
import type { DesktopBrowserBroker } from '../../modules/browser/index.ts'
import { contractHandler } from './contract-handler.ts'

export function browserHostRoutes(host: ReturnType<DesktopBrowserBroker['attach']>) {
  return {
    'browser.host.update': contractHandler(browserHostRpcMethods['browser.host.update'], host.update),
    'browser.host.reply': contractHandler(browserHostRpcMethods['browser.host.reply'], host.reply),
  }
}
