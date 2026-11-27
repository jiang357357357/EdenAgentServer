import path from 'node:path'
import { SHARED_WORKSPACE_BACKUP_DIRECTORY } from '@eden/shared-workspace/backup-directory'

export { containsPath, workspaceRoot, workspaceFile } from '@eden/execution'

export function isWorkspaceBackupPath(relative: string): boolean {
  return relative.toLowerCase().split(path.sep).includes(SHARED_WORKSPACE_BACKUP_DIRECTORY)
}
