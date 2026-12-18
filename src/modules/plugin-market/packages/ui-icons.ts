import { extensionIconKey, type PluginUiDocument } from '@eden/api'
import { staticPngIcon } from './png-icon.ts'
import { staticSvgIcon } from './svg-icon.ts'

export function packageIcons(files: Map<string, Buffer>, fallback?: string) {
  const validated = new Map<string, string>()
  let total = 0
  function resolve(path: string) {
    const cached = validated.get(path)
    if (cached) return cached
    const bytes = files.get(path)
    if (!bytes?.length || bytes.length > 64 * 1024) throw new Error('扩展图标不存在或超过 64 KiB：' + path)
    total += bytes.length
    if (validated.size >= 32 || total > 256 * 1024) throw new Error('扩展图标最多 32 个文件，合计不超过 256 KiB')
    try {
      const svg = path.toLowerCase().endsWith('.svg')
      const safe = svg ? staticSvgIcon(bytes) : staticPngIcon(bytes)
      const uri = 'data:image/' + (svg ? 'svg+xml' : 'png') + ';base64,' + safe.toString('base64')
      validated.set(path, uri)
      return uri
    } catch (error) {
      throw new Error('扩展图标无效：' + path + ' (' + (error instanceof Error ? error.message : 'invalid image') + ')')
    }
  }
  if (fallback && !fallback.startsWith('lucide:')) resolve(fallback)
  return (document: PluginUiDocument, resources: Record<string, string>) => {
    if (fallback && !document.icon) document.icon = fallback
    const items = document.apiVersion === 2
      ? [...document.views, ...document.contributes.commands, ...document.contributes.menus] : document.views
    for (const { icon } of [document, ...items]) {
      if (icon && !icon.startsWith('lucide:')) resources[extensionIconKey(icon)] = resolve(icon)
    }
  }
}
