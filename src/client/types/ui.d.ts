import type { ReactNode } from 'react'
import type { Translate, MenuItem } from './host.js'
import type { Handoff, Stats, InstructionSet, Memory, Document, Page } from './models.js'
export interface TabProps {
  header: ReactNode
  bank: string | null
  t: Translate
  reload: number
  cache: ReturnType<typeof import('../data.js').createDetailCache>
  active: boolean
  onBusy: (path: string, busy: boolean) => void
}
export interface MemoriesProps extends TabProps { openDocument: (id: string) => void; docRequest: Handoff | null }
export interface DocumentsProps extends TabProps { openRequest: Handoff | null; onViewMemories: (id: string) => void }
export type DetailProps = Omit<TabProps, 'header'> & { id: string } & (
  | { kind: 'memory'; onMissing: () => void; render: (memory: Memory) => ReactNode }
  | { kind: 'document'; render: (document: Document) => ReactNode }
  | { kind: 'page'; render: (page: Page) => ReactNode }
)
export interface HeaderInstructionsSummary {
  cwd: string | null
  projectRoot: string | null
  directories: InstructionSet['directories']
  fileCount: number | null
  loadedBytes: number | null
}
export interface HeaderProps {
  quickSwitch: ReactNode
  bank: string | null
  bankItems: MenuItem[]
  stats: Stats | null
  bankInfo: { lastWriteAt?: string | null }
  loaded: boolean
  refreshing: boolean
  errors: string[]
  tab: string
  onTab: (tab: string) => void
  onBank: (bank: string) => void
  onRefresh: () => void
  onSettings: (() => void) | null
  showSettingsPath: boolean
  instructions: HeaderInstructionsSummary | null
  onDirectory: (cwd: string) => void
  t: Translate
  panelPrefix: string
}
