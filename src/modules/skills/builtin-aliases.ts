// Only the exact pre-rename guide can carry its selected state across the rename.
// A later change to the instructions still requires a fresh load.
export const renamedGuides = new Map([
  ['eden-ui-development', { name: 'ui-development', before: '6120094d031f0aff5520a10d682de3a819062871629433a0cb627105d93449f9', after: 'fec41698c8255e608d4cf7b239c8d321f4b0fabd9119c5f9e7d3d7457db70dd8' }],
  ['eden-browser', { name: 'browser', before: 'b5d8248df15195419392f98478e72cfb6f94a78c61163233d6226b963aa23430', after: '666fe66148c9c87d79e797f33f0bc0ee415c5da9fb34e88974dab3cdec24d17d' }],
  ['eden-shared-library', { name: 'shared-library', before: '5189a6fc3c78054939d7ae86e8ef67d01f4689642fd3a493877e8006b74b8e67', after: 'e6181faf9cd8f25adb8e448fa5e110f3f9b47bf80d8e8116d08c1e9a6313da44' }],
  ['eden-memory', { name: 'memory', before: '89fbd94b1c78059434201cc01d0516ea43137d83dd2e737d85595642353225da', after: '52946154d098a4945e2c63e1ddac4bf266d8862caf70033b3d13155d5e0a9cc5' }],
  ['eden-reminders', { name: 'reminders', before: '904e50456749b985647c518e37bc89f7e69b25e4e4791b6500092018a5be7053', after: '8dd633bbb69aa18b7d4bdb1ed242735d38bb542f07ef298f93af478c067946f1' }],
  ['eden-workspace', { name: 'workspace', before: '548ad040bc399fc64354233796b0d5aab4feea580862e24a3d41fa474a8d4189', after: '760207be9a57062b3139c3fb641b409fd2cbc81ec3c00d0862646e9f43e9173b' }],
  ['eden-contact', { name: 'contact', before: '12f0f2c11ee22a13de7c4efdfa2f4cf8e9a3d43f9a58ae60e919ccdf08ee14e3', after: 'a72e22aa1adb27a4c78150bb6b303870b8569b32e4ae1fb03ab0740470f19b93' }],
  ['eden-self-awake', { name: 'self-awake', before: 'd67401e51ece8abfb8508482ebe3032fa18fffb8ef4adec01c834f96f18292bf', after: '45a9ead362ea1c52c99a5fc6b7c23c1cab344f62ece12304104d6880192ffedd' }],
])

export const formerGuideNames = new Map([...renamedGuides].map(([old, guide]) => [guide.name, old]))
