import type { RuntimeTool } from '@eden/runtime-pi'

export function describeTools(tools: RuntimeTool[]) {
  return tools.map(tool => {
    if (tool.parameters.type !== 'object') throw new Error(`Tool "${tool.name}" parameters must have an object root`)
    const source = tool.source ?? 'builtin'
    return {
      name: tool.name, label: tool.name, description: tool.description, parameters: tool.parameters,
      source, version: tool.revision, namespace: source,
      executionMode: tool.executionMode ?? 'sequential', exposure: tool.exposure ?? 'direct',
    }
  })
}
