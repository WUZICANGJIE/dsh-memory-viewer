export const MEMORY = {
  id: 'mem-1',
  text: 'The viewer proxies Hindsight on the Host so the bearer token never reaches the browser.',
  context: 'conversation between an agent and the user',
  factType: 'world',
  date: '2026-10-25T10:00:00+00:00',
  documentId: 'doc-1',
  chunkId: 'doc-1_0',
  mentionedAt: '2026-10-25T10:00:00+00:00',
  occurredStart: null,
  occurredEnd: null,
  entities: ['Hindsight', 'Host'],
  tags: ['source:chat'],
  metadata: { harness: 'dsh' },
  proofCount: 2,
  state: 'valid',
  invalidationReason: null,
  invalidatedAt: null,
  consolidatedAt: null,
  updatedAt: null,
  sourceMemoryIds: [],
  sourceMemories: [],
}

export const MEMORY_2 = {
  ...MEMORY,
  id: 'mem-2',
  text: 'Observations are consolidated from source facts.',
  factType: 'observation',
  documentId: null,
  entities: [],
  tags: [],
  metadata: null,
}

export const DOCUMENT = {
  id: 'doc-1',
  createdAt: '2026-10-25T10:00:00+00:00',
  updatedAt: '2026-10-25T10:00:00+00:00',
  textLength: 42,
  memoryCount: 3,
  tags: ['source:chat'],
  metadata: { platform: 'a2a' },
  originalText: 'user: hello\nassistant: hi there',
  nodesByFactType: { world: 2, experience: 1 },
  retainParams: { context: 'conversation' },
  observationScopes: 'shared',
}

export const PAGE = {
  id: 'page-1',
  name: 'Key decisions',
  description: 'What we decided and why.',
  tags: ['knowledge:decision'],
  timestamp: '2026-10-25T10:00:00+00:00',
  body: '# Decisions\n\n- Keep the token on the Host\n- Render in a slot\n',
  markdown: null,
}

/** Route table for the stub Host. */

export const INSTRUCTIONS = {
  cwd: '/home/u/Projects/app',
  directories: [
    { cwd: '/home/u/Projects/app', displayPath: '~/Projects/app' },
    { cwd: '/home/u/Projects/other', displayPath: '~/Projects/other' },
  ],
  dshHome: '~/.dsh',
  agentsHome: '~/.agents',
  projectRoot: '~/Projects/app',
  files: [
    { absolutePath: '/home/u/.dsh/AGENTS.md', displayPath: '~/.dsh/AGENTS.md', scope: 'user', size: 2048, modifiedAt: '2026-10-01T00:00:00Z', content: '# Global rules\n\n- Be brief.', tooLarge: false, duplicateOf: null },
    { absolutePath: '/home/u/Projects/app/AGENTS.md', displayPath: 'AGENTS.md', scope: 'project', size: 30, modifiedAt: '2026-10-02T00:00:00Z', content: '# App\n', tooLarge: false, duplicateOf: null },
    { absolutePath: '/home/u/Projects/app/CLAUDE.md', displayPath: 'CLAUDE.md', scope: 'project', size: 30, modifiedAt: '2026-10-02T00:00:00Z', content: '# App\n', tooLarge: false, duplicateOf: 'AGENTS.md' },
  ],
}
