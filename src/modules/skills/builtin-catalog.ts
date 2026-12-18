import { BUILTIN_SKILL_GUIDES } from '../../model-prompts/builtin-skills.ts'
import { snapshot } from './snapshot.ts'

// Bundled as TypeScript data so development and standalone builds use identical guides.
const snapshots = BUILTIN_SKILL_GUIDES.map(guide => {
  const displayName = 'displayName' in guide ? `    display_name: ${JSON.stringify(guide.displayName)}\n` : ''
  const channels = 'channels' in guide ? `    channels: ${JSON.stringify(guide.channels)}\n` : ''
  const content = `---\nname: ${guide.name}\ndescription: ${JSON.stringify(guide.description)}\nmetadata:\n  edenagent:\n${displayName}${channels}    profiles: ${JSON.stringify(guide.profiles)}\n---\n${guide.content}\n`
  const files: Record<string, string> = { 'SKILL.md': Buffer.from(content).toString('base64') }
  if ('files' in guide) {
    for (const [filename, text] of Object.entries(guide.files)) {
      if (!/^(scripts|references)\/[^/\\]+\.(md|sh|ps1|py)$/.test(filename)) throw new Error(`Invalid guide resource: ${filename}`)
      files[filename] = Buffer.from(text).toString('base64')
    }
  }
  return snapshot(files, guide.name)
})

export function builtinSkillSnapshots() { return snapshots }
