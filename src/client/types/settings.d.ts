/** Editable row fields, as the settings page holds them. */
export interface SettingsDraft { apiUrl: string; apiTokenEnv: string; bankId: string }

type Located = { value: string; source: 'settings' | 'env' | 'file' | 'default' }

/** `GET /api/memory-viewer/settings`: never carries a token. */
export interface SettingsInfo {
  namespace: string
  values: { apiUrl: string; apiTokenEnv: string; bankId: string }
  effective: {
    apiUrl: string
    bankId: string
    tokenRef: string
    sources: { apiUrl: string; bankId: string; apiToken: 'credential' | 'env' | 'config' | 'file' | 'none'; apiTokenDetail: string | null }
  }
  fallback: { apiUrl: Located; bankId: Located }
  legacyToken: boolean
  configFile: { path: string; found: boolean }
  credentials: boolean
  token: { configured: boolean; writable: boolean; source: string | null }
}

/** `GET /api/memory-viewer/check`. */
export interface CheckResult {
  ok: boolean
  apiUrl: string
  bankId: string
  code?: string
  error?: string
  banks?: string[]
  total?: number
  bankFound?: boolean | null
}

export interface ConfigFormSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: unknown
  /** Composition layer the value resolved over; what an unset field returns to. */
  base: unknown
  revision: number | undefined
  writable: boolean
}
export type SettingsOp = { op: 'set'; path: string[]; value: string } | { op: 'unset'; path: string[] }
/** The subset of `ctx.configForms.get(namespace)` this page uses. */
export interface ConfigForm {
  getSnapshot(): ConfigFormSnapshot
  subscribe(listener: () => void): () => void
  mutate(ops: SettingsOp[], expectedRevision?: number): Promise<boolean>
}

/** Writes through the Host credential service; values never come back. */
export interface CredentialWriter {
  set(ref: string, value: string): Promise<void>
  unset(ref: string): Promise<void>
}

export interface DraftMemory {
  get(key: string): any
  set(key: string, value: any): void
  delete(key: string): void
  clear(): void
  dirty(): boolean
  /** Settles once every write queued for the namespace so far has finished. */
  pending(namespace: string): Promise<void> | undefined
  /** How many writes have started for the namespace. */
  started(namespace: string): number
  /** Queue a write after every earlier one for the namespace; the place is reserved synchronously. */
  exclusive<T>(namespace: string, task: () => Promise<T>): Promise<T>
}
