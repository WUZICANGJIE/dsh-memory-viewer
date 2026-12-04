/** Fields consumed by the UI, after normalization at the Host boundary. */
export interface Memory {
  id: string
  text: string
  context: string | null
  factType: string | null
  state: string | null
  date: string | null
  mentionedAt: string | null
  occurredStart: string | null
  occurredEnd: string | null
  consolidatedAt: string | null
  chunkId: string | null
  documentId: string | null
  proofCount: number | null
  invalidationReason: string | null
  entities: string[]
  tags: string[]
  metadata: unknown
  sourceMemoryIds: string[]
  sourceMemories: Memory[]
}
export interface Document {
  id: string
  createdAt: string | null
  updatedAt: string | null
  textLength: number | null
  memoryCount: number | null
  tags: string[]
  metadata: unknown
  originalText?: string | null
  nodesByFactType?: Record<string, number> | null
  retainParams?: unknown
}
export interface PageNode {
  id: string
  kind: string | null
  name: string
  description: string | null
  timestamp: string | null
  isStale: boolean
  children: PageNode[]
}
export interface Page {
  id: string
  name: string
  description: string | null
  timestamp: string | null
  body: string | null
  tags: string[]
}
export interface Bank { bank_id: string; fact_count?: number; last_write_at?: string | null }
export interface Stats {
  total_nodes: number
  total_documents?: number
  total_observations?: number
  last_memory_write_at?: string | null
  pending_operations?: number
}
export interface Handoff { id: string; bank: string | null }
export interface InstructionFile {
  absolutePath: string
  displayPath: string
  scope: 'user' | 'project'
  size: number
  modifiedAt: string
  content: string | null
  tooLarge: boolean
  duplicateOf: string | null
}
export interface InstructionSet {
  cwd: string | null
  directories: { cwd: string; displayPath: string }[]
  dshHome: string
  agentsHome: string
  projectRoot: string | null
  files: InstructionFile[]
}
