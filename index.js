/**
 * Memory viewer — Host half.
 *
 * A read-only, same-origin route family for the browser panel: it proxies the
 * Hindsight HTTP API and lists the AGENTS.md-style workspace instruction files
 * dsh loads into a session. Two rules shape this module:
 *
 * 1. The Hindsight bearer token never leaves this process. The browser asks for
 *    a route, the Host attaches `Authorization` and forwards it.
 * 2. DSH admits the request and dispatches exact Fetch routes only to owners.
 *    This applies to Hindsight, settings and workspace instructions alike.
 *
 * Only GET is served: the viewer never writes to a memory bank. Its settings
 * page writes through DSH's settings and credential services, not these routes;
 * the volatile Config fields below pick those writes up without a remount.
 */
import { createReadStream } from 'node:fs'
import { lstat, open, readFile, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, normalize, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import z from '@deepseek-ai/schemastery'

/** Stable cordis plugin name. */
export const name = 'memory-viewer'

/** Services required before the routes can mount. */
export const inject = ['connection']

/** A DSH credential reference: a POSIX shell identifier. */
const CREDENTIAL_REF = /^[A-Za-z_][A-Za-z0-9_]*$/

/** Credential reference used when the row names none; the same name as the environment override. */
export const DEFAULT_TOKEN_REF = 'HINDSIGHT_API_TOKEN'

/**
 * Row configuration. The volatile fields are what the settings page edits: a
 * save commits them into the running references without remounting the
 * routes. The token itself never lives here; `apiTokenEnv` names the DSH
 * credential that holds it.
 */
export const Config = z.object({
  apiUrl: z.string().default('').volatile()
    .description('Hindsight server URL. Empty follows HINDSIGHT_API_URL, then ~/.hindsight/coding-agent.json.'),
  apiTokenEnv: z.string().pattern(CREDENTIAL_REF).role('credential-ref').volatile()
    .description(`DSH credential reference holding the Hindsight API token (default ${DEFAULT_TOKEN_REF}).`),
  bankId: z.string().default('').volatile()
    .description('Default bank. Empty follows HINDSIGHT_BANK_ID, then ~/.hindsight/coding-agent.json.'),
  apiToken: z.string().role('secret')
    .description('Deprecated plaintext token; store the token in DSH credentials instead.'),
})

/** Upstream request budget; a hung Hindsight server must not hang the panel. */
const UPSTREAM_TIMEOUT_MS = 20000

/** The coding-agent config file is re-read at most this often. */
const CONFIG_TTL_MS = 5000

/** The exact paths this plugin owns. */
export { ROUTES } from './shared/routes.js'
import { ROUTES } from './shared/routes.js'

// ---------------------------------------------------------------- settings ---

function isMissingFile(error) {
  return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
}

/** Path of the Hindsight coding-agent config this Host reads. */
function configPath() {
  const override = process.env.HINDSIGHT_CONFIG
  if (typeof override === 'string' && override !== '') return override
  return join(homedir(), '.hindsight', 'coding-agent.json')
}

/** One row field: volatile fields arrive as references with `get()`, plain rows as values. */
function rowValue(config, field) {
  const entry = config?.[field]
  const value = entry !== null && typeof entry === 'object' && typeof entry.get === 'function' ? entry.get() : entry
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Build the settings resolver for one plugin row.
 *
 * Server and bank: row config (what the settings page writes), then the
 * documented environment variables, then `~/.hindsight/coding-agent.json`. The
 * file is the source of truth the memory engine itself reads, so pointing the
 * viewer at the same server needs no second configuration.
 *
 * Token: the DSH credential named by `apiTokenEnv` (stored value, then the
 * launch environment, as the credential service orders them), then a legacy
 * plaintext `apiToken` row field, then the file. It is resolved per request,
 * so a token saved from the settings page applies to the next request.
 *
 * @param config - the Loader row config (may be empty).
 * @param getCredentials - the DSH credential service when this composition has one.
 * @returns a function resolving `{apiUrl, apiToken, bankId, tokenRef, sources}`.
 */
function createSettingsReader(config, getCredentials) {
  let cachedAt = 0
  let cached = null

  // One read per TTL window, shared by every request that lands inside it —
  // including a missing or broken file, which would otherwise be re-read per request.
  const readFileConfig = (noteFailure) => {
    const now = Date.now()
    if (cached !== null && now - cachedAt < CONFIG_TTL_MS) return cached
    cachedAt = now
    cached = readFile(configPath(), 'utf8').then(
      (text) => {
        const value = JSON.parse(text)
        if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value
        noteFailure('config', 'invalid')
        return null
      },
    ).catch((error) => {
      if (!isMissingFile(error)) {
        noteFailure('config', error instanceof SyntaxError ? 'invalid' : 'read')
      }
      return null
    })
    return cached
  }

  /**
   * Server and bank with the layer that supplied each. `row` is the live row
   * snapshot for a request, or `null` to show what emptied fields fall back to.
   * @param {Record<string, any> | null} file
   * @param {{apiUrl: string, bankId: string} | null} row
   */
  const locate = (file, row) => {
    /** @param {'apiUrl' | 'bankId'} field @param {string} envName @returns {{value: string, source: string} | null} */
    const pick = (field, envName) => {
      const fromRow = row !== null ? row[field] : ''
      if (fromRow !== '') return { value: fromRow, source: 'settings' }
      const fromEnv = process.env[envName]
      if (typeof fromEnv === 'string' && fromEnv !== '') return { value: fromEnv, source: 'env' }
      const fromFile = file?.[field]
      if (typeof fromFile === 'string' && fromFile !== '') return { value: fromFile, source: 'file' }
      return null
    }
    let apiUrl = pick('apiUrl', 'HINDSIGHT_API_URL')
    if (apiUrl === null && file?.serverMode === 'daemon') {
      apiUrl = { value: `http://127.0.0.1:${typeof file.apiPort === 'number' ? file.apiPort : 9077}`, source: 'file' }
    }
    apiUrl ??= { value: 'http://localhost:8888', source: 'default' }
    return {
      apiUrl: { value: apiUrl.value.replace(/\/+$/, ''), source: apiUrl.source },
      bankId: pick('bankId', 'HINDSIGHT_BANK_ID') ?? { value: 'default', source: 'default' },
    }
  }

  const snapshotRow = () => ({
    apiUrl: rowValue(config, 'apiUrl'),
    bankId: rowValue(config, 'bankId'),
    apiTokenEnv: rowValue(config, 'apiTokenEnv'),
    apiToken: rowValue(config, 'apiToken'),
  })

  const tokenRef = (rawRef = rowValue(config, 'apiTokenEnv')) =>
    CREDENTIAL_REF.test(rawRef) ? rawRef : DEFAULT_TOKEN_REF

  /**
   * The token and its layer, given an already-resolved credential lookup when a
   * credential service is present.
   * @param {Record<string, any> | null} file
   * @param {string} ref
   * @param {string} legacyToken
   * @param {boolean} hasCredentials
   * @param {{value?: unknown, source?: unknown} | undefined} hit
   */
  const finishToken = (file, ref, legacyToken, hasCredentials, hit) => {
    if (hasCredentials) {
      if (typeof hit?.value === 'string' && hit.value !== '') {
        return { value: hit.value, source: 'credential', detail: typeof hit.source === 'string' ? hit.source : null }
      }
    } else {
      const fromEnv = process.env[ref]
      if (typeof fromEnv === 'string' && fromEnv !== '') return { value: fromEnv, source: 'env', detail: null }
    }
    if (legacyToken !== '') return { value: legacyToken, source: 'config', detail: null }
    const fromFile = file?.apiToken
    if (typeof fromFile === 'string' && fromFile !== '') return { value: fromFile, source: 'file', detail: null }
    return { value: '', source: 'none', detail: null }
  }

  const readWithFile = async (noteFailure, row, credentials) => {
    // Snapshot all volatile row fields together before awaiting async I/O so a
    // concurrent settings save cannot pair an old token with a new server URL.
    const ref = tokenRef(row.apiTokenEnv)
    const filePromise = readFileConfig(noteFailure)
    /** @type {Record<string, any> | null} */
    let file
    /** @type {{value?: unknown, source?: unknown} | undefined} */
    let hit
    if (credentials !== undefined) {
      // A failing credential provider falls through to the legacy and file layers.
      const resolveToken = async () => {
        try {
          return await credentials.resolve(ref)
        } catch {
          noteFailure('credentials', 'resolve')
          return undefined
        }
      }
      ;[file, hit] = await Promise.all([filePromise, resolveToken()])
    } else {
      file = await filePromise
    }
    const { apiUrl, bankId } = locate(file, row)
    const token = finishToken(file, ref, row.apiToken, credentials !== undefined, hit)
    return {
      file,
      settings: {
        apiUrl: apiUrl.value,
        apiToken: token.value,
        bankId: bankId.value,
        tokenRef: ref,
        sources: { apiUrl: apiUrl.source, bankId: bankId.source, apiToken: token.source, apiTokenDetail: token.detail },
      },
    }
  }

  const read = async (noteFailure, row = snapshotRow()) =>
    (await readWithFile(noteFailure, row, getCredentials(noteFailure))).settings

  /** What the settings page shows from this request's resolved settings and config file snapshot.
   * @param {Record<string, any> | null} file
   * @param {Awaited<ReturnType<typeof read>>} effective
   * @param {ReturnType<typeof snapshotRow>} row
   */
  const describe = (file, effective, row) => {
    const fallback = locate(file, null)
    return {
      values: { apiUrl: row.apiUrl, apiTokenEnv: row.apiTokenEnv, bankId: row.bankId },
      effective: { apiUrl: effective.apiUrl, bankId: effective.bankId, tokenRef: effective.tokenRef, sources: effective.sources },
      fallback: { apiUrl: fallback.apiUrl, bankId: fallback.bankId },
      legacyToken: row.apiToken !== '',
      configFile: { path: tildePath(configPath()), found: file !== null },
    }
  }
  return Object.assign(read, { readWithFile, describe, snapshotRow, tokenRef, readFileConfig })
}

// ------------------------------------------------------------------- upstream ---

/** A header value Node's fetch accepts: visible Latin-1 and inner spaces, no control characters. */
const HEADER_SAFE = /^[!-~\u0080-ÿ](?:[ -~\u0080-ÿ]*[!-~\u0080-ÿ])?$/

/**
 * Remove a secret from text bound for the browser. Transport errors quote the
 * header value they rejected, and a misbehaving server may echo the request.
 * @param {unknown} text
 * @param {string} secret
 */
function redact(text, secret) {
  const value = typeof text === 'string' ? text : String(text)
  return secret === '' ? value : value.split(secret).join('[redacted]')
}

/**
 * One upstream GET against Hindsight.
 * @returns `{status, body}`; a transport failure becomes 502 with a message.
 */
async function apiGet(settings, pathAndQuery, { signal, purpose, noteFailure }) {
  const url = `${settings.apiUrl}${pathAndQuery}`
  const headers = { accept: 'application/json' }
  if (settings.apiToken !== '') {
    // Refuse before fetch, whose error message would quote the whole header.
    if (!HEADER_SAFE.test(settings.apiToken)) {
      noteFailure('credentials', 'token')
      return { status: 502, body: { error: 'the Hindsight API token contains characters that cannot be sent in an HTTP header', code: 'token' } }
    }
    headers.authorization = `Bearer ${settings.apiToken}`
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS)
  try {
    const response = await fetch(url, { headers, signal: AbortSignal.any([controller.signal, signal]) })
    const text = await response.text()
    let body = null
    if (text !== '') {
      try {
        body = JSON.parse(text)
      } catch {
        noteFailure('response', 'invalid_json')
        return { status: 502, body: { error: 'Hindsight returned an invalid JSON response' } }
      }
    }
    if (response.ok === false) {
      // Retain can replace a listed memory before the panel requests its detail.
      const retired = purpose === 'memory' && response.status === 404
      if (!retired && response.status !== 304) {
        noteFailure('upstream', response.status === 401 || response.status === 403 ? 'auth' : 'http')
      }
      const detail = typeof body?.detail === 'string' ? body.detail : typeof body?.error === 'string' ? body.error : `Hindsight answered ${response.status}`
      return { status: response.status, body: { error: redact(detail, settings.apiToken) } }
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      noteFailure('response', 'invalid_object')
      return { status: 502, body: { error: 'Hindsight returned an invalid response object' } }
    }
    return { status: 200, body }
  } catch (error) {
    const timedOut = error?.name === 'AbortError' && signal.aborted === false
    noteFailure('upstream', timedOut ? 'timeout' : 'unreachable')
    const message = timedOut ? `Hindsight did not answer within ${UPSTREAM_TIMEOUT_MS} ms` : `cannot reach Hindsight at ${settings.apiUrl}: ${error?.message ?? String(error)}`
    return { status: 502, body: { error: redact(message, settings.apiToken), code: timedOut ? 'timeout' : 'unreachable' } }
  } finally {
    clearTimeout(timer)
  }
}

// ---------------------------------------------------------------- normalize ---

/** One path component for a bank/memory/document/page id, excluding URL dot segments. */
function segment(value) {
  const text = String(value)
  if (text === '.' || text === '..') throw new RequestError('invalid path component: dot segments are not allowed')
  return encodeURIComponent(text)
}

/** Parse an integer query parameter with a floor and a cap. */
function intParam(params, key, fallback, min, max) {
  const raw = params.get(key)
  if (raw === null) return fallback
  const value = Number.parseInt(raw, 10)
  if (Number.isFinite(value) === false) return fallback
  return Math.min(Math.max(value, min), max)
}

/** One memory, normalized across the list shape (`fact_type`, string entities) and the detail shape (`type`, array entities). */
function normalizeMemory(item) {
  if (item === null || typeof item !== 'object') return null
  let entities
  if (Array.isArray(item.entities)) {
    entities = item.entities
  } else if (typeof item.entities === 'string' && item.entities !== '') {
    entities = []
    for (const part of item.entities.split(',')) {
      const trimmed = part.trim()
      if (trimmed !== '') entities.push(trimmed)
    }
  } else {
    entities = []
  }
  const sourceMemories = []
  if (Array.isArray(item.source_memories) && item.source_memories.length > 0) {
    for (const raw of item.source_memories) {
      const normalized = normalizeMemory(raw)
      if (normalized !== null) sourceMemories.push(normalized)
    }
  }
  return {
    id: item.id ?? null,
    text: item.text ?? '',
    context: item.context ?? null,
    factType: item.fact_type ?? item.type ?? null,
    date: item.date ?? null,
    documentId: item.document_id ?? null,
    chunkId: item.chunk_id ?? null,
    mentionedAt: item.mentioned_at ?? null,
    occurredStart: item.occurred_start ?? null,
    occurredEnd: item.occurred_end ?? null,
    entities,
    tags: Array.isArray(item.tags) ? item.tags : [],
    metadata: item.metadata ?? null,
    proofCount: typeof item.proof_count === 'number' ? item.proof_count : null,
    state: item.state ?? null,
    invalidationReason: item.invalidation_reason ?? null,
    invalidatedAt: item.invalidated_at ?? null,
    consolidatedAt: item.consolidated_at ?? null,
    updatedAt: item.updated_at ?? null,
    sourceMemoryIds: Array.isArray(item.source_memory_ids) ? item.source_memory_ids : [],
    sourceMemories,
  }
}

/** One document list item. */
function normalizeDocument(item) {
  if (item === null || typeof item !== 'object') return null
  return {
    id: item.id ?? null,
    createdAt: item.created_at ?? null,
    updatedAt: item.updated_at ?? null,
    textLength: typeof item.text_length === 'number' ? item.text_length : null,
    memoryCount: typeof item.memory_unit_count === 'number' ? item.memory_unit_count : null,
    tags: Array.isArray(item.tags) ? item.tags : [],
    metadata: item.document_metadata ?? null,
  }
}

/** One page tree node. */
function normalizeNode(node) {
  if (node === null || typeof node !== 'object') return null
  const children = []
  if (Array.isArray(node.children) && node.children.length > 0) {
    for (const child of node.children) {
      const normalized = normalizeNode(child)
      if (normalized !== null) children.push(normalized)
    }
  }
  return {
    id: node.id ?? null,
    kind: node.kind ?? null,
    name: node.name ?? '',
    description: node.description ?? null,
    tags: Array.isArray(node.tags) ? node.tags : [],
    timestamp: node.timestamp ?? null,
    isStale: node.is_stale === true,
    lastRefreshFailedAt: node.last_refresh_failed_at ?? null,
    trigger: node.trigger ?? null,
    children,
  }
}

// -------------------------------------------------------------- instructions ---

// Discovery mirrors @deepseek-ai/dsh-agent-instructions with its default row
// config. That package is not importable from a linked plugin, so its rules are
// restated here: user-global files, then every candidate from the project root
// down to the session's working directory, broad to specific.

/** Files over this size are ignored by the loader (its `maxSourceBytes` default). */
const MAX_INSTRUCTION_BYTES = 1024 * 1024

/** Same-directory candidates in load order: base files, then local overlays. */
const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'AGENTS.local.md', 'CLAUDE.local.md']

/** Entries whose presence marks the project root. */
const PROJECT_ROOT_MARKERS = ['.git']

/** The two user-global roots: `$DSH_HOME` (or `~/.dsh`) and `$DSH_AGENTS_HOME` (or `~/.agents`). */
function instructionHomes(home) {
  const fromEnv = (key) => {
    const value = process.env[key]
    if (typeof value !== 'string' || value.trim() === '') return null
    if (value === '~') return resolve(home)
    return resolve(value.startsWith('~/') || value.startsWith('~\\') ? join(home, value.slice(2)) : value)
  }
  return {
    dshHome: fromEnv('DSH_HOME') ?? join(home, '.dsh'),
    agentsHome: fromEnv('DSH_AGENTS_HOME') ?? join(home, '.agents'),
  }
}

/** A path under the home directory as `~/…`. */
function tildePath(path, home = homedir()) {
  if (path === home) return '~'
  return path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path
}

/** `stat`, with a missing entry as null; any other failure is thrown, not mistaken for absence. */
async function statOrNull(path, signal) {
  signal.throwIfAborted()
  try {
    return await stat(path)
  } catch (error) {
    if (isMissingFile(error)) return null
    throw error
  }
}

/** The nearest directory at or above `cwd` holding a root marker, else `cwd` itself. */
async function findProjectRoot(cwd, signal) {
  for (let dir = cwd; ;) {
    for (const marker of PROJECT_ROOT_MARKERS) {
      if (await statOrNull(join(dir, marker), signal) !== null) return dir
    }
    const parent = dirname(dir)
    if (parent === dir) return cwd
    dir = parent
  }
}

/** Directories from `root` down to `cwd`, inclusive. */
function ancestorChain(root, cwd) {
  const chain = [cwd]
  for (let dir = cwd; dir !== root;) {
    const parent = dirname(dir)
    if (parent === dir) break
    dir = parent
    chain.push(dir)
  }
  chain.reverse()
  return chain
}

/** One candidate's metadata, or null when missing, unreadable, or not a regular file. */
async function statCandidate(absolutePath, signal, noteFailure) {
  if (signal.aborted) return null
  try {
    const info = await statOrNull(absolutePath, signal)
    signal.throwIfAborted()
    if (info === null || info.isFile() === false) return null
    return info
  } catch {
    signal.throwIfAborted()
    noteFailure('instructions', 'stat')
    return null
  }
}

/**
 * Read one existing candidate from a single open FileHandle and verify its
 * metadata did not change mid-read (retrying once on an in-place overwrite or
 * replacement) so `size`, `modifiedAt`, and streamed content match one version;
 * content is withheld when the loader would ignore it as too large.
 * @param {string} absolutePath
 * @param {AbortSignal} signal
 */
async function readCandidateContent(absolutePath, signal, noteFailure) {
  for (let attempt = 0; attempt < 2; attempt++) {
    signal.throwIfAborted()
    let handle = null
    let streamCreated = false
    try {
      handle = await open(absolutePath, 'r')
      const info = await handle.stat()
      signal.throwIfAborted()
      if (info.isFile() === false) return null
      const file = { absolutePath, size: info.size, modifiedAt: info.mtime.toISOString() }
      if (info.size > MAX_INSTRUCTION_BYTES) return { ...file, content: null, tooLarge: true }
      const parts = []
      let bytes = 0
      let tooLarge = false
      const stream = createReadStream(absolutePath, { fd: handle, autoClose: true, encoding: 'utf8', signal })
      streamCreated = true
      for await (const chunk of stream) {
        bytes += Buffer.byteLength(chunk, 'utf8')
        if (bytes > MAX_INSTRUCTION_BYTES) {
          tooLarge = true
          break
        }
        parts.push(chunk)
      }
      const after = await statOrNull(absolutePath, signal)
      signal.throwIfAborted()
      const changed = after === null || after.ino !== info.ino || after.size !== info.size || after.mtimeMs !== info.mtimeMs
      if (changed) {
        if (attempt === 0) continue
        return null
      }
      return tooLarge ? { ...file, content: null, tooLarge: true } : { ...file, content: parts.join(''), tooLarge: false }
    } catch (error) {
      signal.throwIfAborted()
      if (!isMissingFile(error)) noteFailure('instructions', 'read')
      return null
    } finally {
      if (handle !== null && !streamCreated) await handle.close().catch(() => {})
    }
  }
  return null
}

/**
 * The instruction chain a session in `cwd` loads. Within one candidate group
 * (the two user-global roots, or one project directory) a file whose trimmed
 * content repeats an earlier one names that file in `duplicateOf`: the loader
 * renders it only once.
 * @param {string | null} cwd - absolute working directory, or null for the user-global files alone.
 * @param {AbortSignal} signal - cancelled when the browser disconnects.
 */
async function discoverInstructions(cwd, signal, noteFailure) {
  const home = homedir()
  const { dshHome, agentsHome } = instructionHomes(home)
  const formatUser = (path) => tildePath(path, home)
  const groups = [{ scope: 'user', paths: [join(dshHome, 'AGENTS.md'), join(agentsHome, 'AGENTS.md')], display: formatUser }]
  const projectRoot = cwd === null ? null : await findProjectRoot(cwd, signal)
  if (projectRoot !== null) {
    const display = (path) => relative(projectRoot, path)
    for (const dir of ancestorChain(projectRoot, cwd)) {
      groups.push({ scope: 'project', paths: INSTRUCTION_FILES.map((file) => join(dir, file)), display })
    }
  }
  const seen = new Set()
  const files = []
  // Probe one directory group at a time concurrently so a cancelled scan stops
  // before queueing stats for deeper directories, then stream existing files
  // sequentially from a single open handle per file.
  for (const group of groups) {
    signal.throwIfAborted()
    const groupCandidates = []
    for (const path of group.paths) {
      if (seen.has(path)) continue
      seen.add(path)
      groupCandidates.push({ path, scope: group.scope, displayPath: group.display(path) })
    }
    if (groupCandidates.length === 0) continue
    const infos = await Promise.all(groupCandidates.map((candidate) => statCandidate(candidate.path, signal, noteFailure)))
    signal.throwIfAborted()
    /** @type {Map<string, string>} */
    const kept = new Map()
    for (let index = 0; index < groupCandidates.length; index++) {
      if (infos[index] === null) continue
      signal.throwIfAborted()
      const candidate = groupCandidates[index]
      const file = await readCandidateContent(candidate.path, signal, noteFailure)
      if (file === null) continue
      const trimmed = file.content?.trim()
      const original = trimmed === undefined ? undefined : kept.get(trimmed)
      if (trimmed !== undefined && original === undefined) kept.set(trimmed, candidate.displayPath)
      files.push({ ...file, scope: candidate.scope, displayPath: candidate.displayPath, duplicateOf: original ?? null })
    }
  }
  return {
    dshHome: formatUser(dshHome),
    agentsHome: formatUser(agentsHome),
    projectRoot: projectRoot === null ? null : formatUser(projectRoot),
    files,
  }
}

/**
 * Distinct working directories of the live sessions, most recently created
 * first. Sessions are read without an inject requirement, so a profile without
 * them still serves the user-global files.
 * @returns `{cwd, displayPath}` entries; empty when sessions are unavailable.
 */
function listSessionDirectories(ctx, noteFailure) {
  try {
    const sessions = ctx.get?.('sessions')?.list?.()
    if (!Array.isArray(sessions)) return []
    const workingDirectory = ctx.get?.('workingDirectory')
    const home = homedir()
    const directories = new Set()
    const result = []
    for (let index = sessions.length - 1; index >= 0; index--) {
      const session = sessions[index]
      let cwd
      try {
        cwd = workingDirectory?.get(session)
      } catch {
        noteFailure('instructions', 'directory')
        cwd = undefined
      }
      cwd ??= session?.header?.cwd
      if (typeof cwd !== 'string' || isAbsolute(cwd) === false || directories.has(cwd)) continue
      directories.add(cwd)
      result.push({ cwd, displayPath: tildePath(cwd, home) })
    }
    return result
  } catch {
    noteFailure('instructions', 'sessions')
    return []
  }
}

// ----------------------------------------------------------- workspace policy ---

// hindsight-coding-agents 0.10.1, dist/dsh.js: loadConfig applies environment,
// then file, then harness. This reports config admission, not credentials,
// plugin lifecycle, server availability or the agent's cached runtime state.
function envFlag(value) {
  if (!value?.trim()) return undefined
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
}

const PATH_RULE_TRAILING_SEP = process.platform === 'win32' ? /\\+$/ : /\/+$/

function workspaceConfig(file) {
  if (!file) return null
  const dsh = file.harnesses?.dsh
  const raw = {
    disabled: envFlag(process.env.HINDSIGHT_DISABLED),
    dynamicBankId: envFlag(process.env.HINDSIGHT_DYNAMIC_BANK_ID),
    bankId: process.env.HINDSIGHT_BANK_ID,
    requireGitRepo: envFlag(process.env.HINDSIGHT_REQUIRE_GIT_REPO),
    resolveWorktrees: envFlag(process.env.HINDSIGHT_RESOLVE_WORKTREES),
    optInOnly: envFlag(process.env.HINDSIGHT_OPT_IN_ONLY),
    optInPaths: process.env.HINDSIGHT_OPT_IN_PATHS?.split(',').map(path => path.trim()),
    ...file,
    ...dsh,
  }
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  const sections = [file.harnesses, dsh, file.paths, dsh?.paths, file.banks, dsh?.banks, raw.mapPathToBank]
  if (sections.some(value => value !== undefined && !record(value))) return null
  const flags = [raw.disabled, raw.optInOnly, raw.resolveWorktrees, raw.requireGitRepo, raw.dynamicBankId]
  if (flags.some(value => value !== undefined && typeof value !== 'boolean')) return null
  if (raw.optInPaths !== undefined && !Array.isArray(raw.optInPaths)) return null
  if (raw.bankId !== undefined && typeof raw.bankId !== 'string') return null
  if (Object.values(raw.mapPathToBank ?? {}).some(value => typeof value !== 'string' || !value)) return null
  const paths = { ...file.paths, ...dsh?.paths }
  const banks = { ...file.banks, ...dsh?.banks }
  const validSections = map => {
    for (const section of Object.values(map)) {
      if (!record(section) || (section.disabled !== undefined && typeof section.disabled !== 'boolean')) return false
    }
    return true
  }
  if (!validSections(paths) || !validSections(banks)) return null
  const dynamic = raw.dynamicBankId ?? !raw.bankId
  const home = homedir()
  const optInEntries = []
  if (raw.optInPaths !== undefined) {
    for (const path of raw.optInPaths) {
      if (typeof path === 'string' && path.trim()) optInEntries.push([path, true])
    }
  }
  return {
    disabled: raw.disabled,
    bankId: dynamic ? null : (raw.bankId || 'coding'),
    banks,
    bankRules: Object.values(banks).some(bank => bank?.disabled !== undefined),
    requireGitRepo: raw.requireGitRepo,
    resolveWorktrees: raw.resolveWorktrees ?? true,
    optInOnly: raw.optInOnly,
    optIn: pathRules(optInEntries, home),
    mapped: pathRules(Object.entries(raw.mapPathToBank ?? {}), home),
    paths: pathRules(Object.entries(paths), home),
  }
}

function comparablePath(path) {
  const nfc = path.normalize('NFC')
  return process.platform === 'win32' ? nfc.toLowerCase() : nfc
}

function pathRules(entries, home) {
  return entries.map(([key, value]) => {
    const path = key === '~' || key.startsWith('~/') ? join(home, key.slice(1)) : key
    const dir = comparablePath(normalize(path).replace(PATH_RULE_TRAILING_SEP, ''))
    return { dir, prefix: dir + sep, length: dir.length, value }
  }).sort((a, b) => b.length - a.length)
}

function lookup(rules, cwd) {
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i]
    if (cwd === rule.dir || cwd.startsWith(rule.prefix)) return rule.value
  }
  return undefined
}

// Only stat markers above a registry path. Never run git, read repository
// contents or follow worktree pointers, bare layouts or external fallback roots.
function ordinaryRepo(dir, repos, signal) {
  let pending = repos.get(dir)
  if (pending !== undefined) return pending
  const marker = async (file) => {
    if (signal?.aborted) return undefined
    try {
      return await lstat(file)
    } catch (error) {
      if (isMissingFile(error)) return null
      throw error
    }
  }
  pending = (async () => {
    try {
      const git = await marker(join(dir, '.git'))
      if (git === undefined) return null
      if (git) {
        if (!git.isDirectory()) return null
        const commondir = await marker(join(dir, '.git', 'commondir'))
        return commondir === null ? true : null
      }
      const head = await marker(join(dir, 'HEAD'))
      if (head !== null) return null
      const parent = dirname(dir)
      if (parent === dir) return process.env.CLAUDE_PROJECT_DIR ? null : false
      return await ordinaryRepo(parent, repos, signal)
    } catch {
      return null
    }
  })()
  repos.set(dir, pending)
  return pending
}

async function workspaceEnabled(config, path, repos, signal) {
  if (!config || typeof path !== 'string' || !isAbsolute(path) || path.includes('\0')) return null
  if (config.disabled) return false
  const normalized = normalize(path)
  const canonical = normalized.length > 1 && dirname(normalized) !== normalized
    ? normalized.replace(PATH_RULE_TRAILING_SEP, '')
    : normalized
  const cwd = comparablePath(canonical)
  const mapped = lookup(config.mapped, cwd)
  const section = lookup(config.paths, cwd)
  const needsOptIn = config.optInOnly && !mapped && !lookup(config.optIn, cwd)
  const needsRepo = config.requireGitRepo && !mapped
  // An ordinary repo's root is an ancestor, already covered by prefix matching.
  // A linked worktree could inherit a rule from an unrelated main directory.
  const fallback = config.resolveWorktrees && (
    (needsOptIn && (config.optIn.length || config.mapped.length)) ||
    (!section && config.paths.length) || (!mapped && config.mapped.length && config.bankRules)
  )
  if (needsRepo || fallback) {
    const repo = await ordinaryRepo(canonical, repos, signal)
    if (repo === null || (needsRepo && !repo)) return repo
  }
  if (needsOptIn) return false
  const bankId = mapped || config.bankId
  if (!bankId && config.bankRules) return null
  const bank = bankId && config.banks[bankId]
  return !(bank?.disabled ?? section?.disabled)
}

async function listWorkspacePolicy(ctx, readFileConfig, noteFailure, signal) {
  try {
    const registry = ctx.get ? ctx.get('workspaceRegistry') : ctx.workspaceRegistry
    const rows = await registry?.list?.()
    signal?.throwIfAborted()
    if (!Array.isArray(rows) || rows.length === 0) return []
    const config = workspaceConfig(await readFileConfig(noteFailure))
    signal?.throwIfAborted()
    // Concurrent workspaces can share directories and ancestor markers, only within this request.
    const repos = new Map()
    const byPath = new Map()
    const results = await Promise.all(rows.map(async row => {
      const workspaceId = row?.id
      if (typeof workspaceId !== 'string' || !workspaceId.trim() || /[\/\\\0]/.test(workspaceId)) return null
      if (!config) return { workspaceId, enabled: null }
      try {
        const path = registry.environments.mainDirectory(row.defaultEnvironmentId)
        if (typeof path !== 'string') return { workspaceId, enabled: null }
        let enabled = byPath.get(path)
        if (enabled === undefined) {
          enabled = workspaceEnabled(config, path, repos, signal)
          byPath.set(path, enabled)
        }
        return { workspaceId, enabled: await enabled }
      } catch {
        return { workspaceId, enabled: null }
      }
    }))
    return results.filter(Boolean)
  } catch (error) {
    if (signal?.aborted) throw error
    noteFailure('workspace', 'registry')
    return []
  }
}

// ------------------------------------------------------------------- routing ---

// Fail closed if a new call site accidentally supplies free-form data.
const FAILURE_CODES = {
  config: ['read', 'invalid'],
  workspace: ['registry'],
  credentials: ['lookup', 'resolve', 'describe', 'token'],
  settings: ['read'],
  upstream: ['auth', 'http', 'timeout', 'unreachable'],
  response: ['invalid_json', 'invalid_object', 'invalid_shape', 'empty'],
  instructions: ['sessions', 'directory', 'discovery', 'stat', 'read'],
  request: ['unexpected'],
}

/** Bodies at least this large are gzipped when the browser accepts it. */
const COMPRESS_MIN_BYTES = 4096

const gzipAsync = promisify(gzip)

/** The carrier still expects a Response when its request signal aborts. */
function cancelledResponse() {
  return new Response(null, { status: 499 })
}

/** Whether an Accept-Encoding header accepts gzip (respecting explicit q=0). */
function acceptsGzipEncoding(accepts) {
  if (accepts === '') return false
  const lower = accepts.toLowerCase()
  if (lower.includes('gzip') === false) return false
  for (const entry of lower.split(',')) {
    const [encoding, ...parameters] = entry.trim().split(';')
    if (encoding !== 'gzip') continue
    const quality = parameters.find((part) => part.trim().startsWith('q='))
    if (quality === undefined || Number(quality.trim().slice(2)) > 0) return true
  }
  return false
}

/** DSH forwards the Fetch headers and body bytes directly to the browser. */
async function jsonResponse(request, status, body) {
  /** @type {Record<string, string>} */
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    vary: 'accept-encoding',
  }
  if (status === 304) return new Response(null, { status, headers })
  const json = JSON.stringify(body ?? null)
  const length = Buffer.byteLength(json)
  let compressed = null
  if (length >= COMPRESS_MIN_BYTES && acceptsGzipEncoding(request.headers.get('accept-encoding') ?? '')) {
    try {
      const gzipped = await gzipAsync(json, { level: 5 })
      if (gzipped.length < length) {
        compressed = gzipped
        headers['content-encoding'] = 'gzip'
      }
    } catch {
      // Serve the original JSON if compression fails.
    }
    if (request.signal.aborted) return cancelledResponse()
  }
  headers['content-length'] = String(compressed?.length ?? length)
  return new Response(compressed ?? json, { status, headers })
}

/** A 4xx raised while reading the request; becomes its status and message. */
class RequestError extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

/** Required id parameter. */
function requireId(params, key) {
  const value = params.get(key)
  if (value === null || value === '') throw new RequestError(`missing required parameter: ${key}`)
  return value
}

/** List paging, clamped. */
function paging(params, fallbackLimit) {
  return {
    limit: intParam(params, 'limit', fallbackLimit, 1, 100),
    offset: intParam(params, 'offset', 0, 0, 1_000_000),
  }
}

const bankBase = (bank) => `/v1/default/banks/${segment(bank)}`

/** A list body with normalized items and the paging fields the panel reads. */
function normalizeList(body, normalize) {
  requireArray(body.items, 'items')
  const items = body.items.map((item) => normalize(requireRecord(item)))
  return {
    items,
    total: typeof body?.total === 'number' ? body.total : items.length,
    limit: typeof body?.limit === 'number' ? body.limit : null,
    offset: typeof body?.offset === 'number' ? body.offset : null,
  }
}

/** Reject contract drift instead of silently displaying an empty bank. */
class ResponseShapeError extends Error {}

function requireArray(value, field) {
  if (!Array.isArray(value)) throw new ResponseShapeError(`invalid Hindsight response: ${field} must be an array`)
  return value
}

function requireRecord(value, idField = 'id') {
  if (value === null || typeof value !== 'object' || typeof value[idField] !== 'string' || value[idField] === '') {
    throw new ResponseShapeError(`invalid Hindsight response: missing ${idField}`)
  }
  return value
}

/**
 * Build every route this plugin owns.
 * @param readSettings - async settings resolver, with `describe` for the settings page.
 * @param ctx - Host context for optional session and workspace services.
 * @param describeOwner - settings namespace and token-credential state, never a value.
 * @returns the route list for `ctx.connection.fetch.register`.
 */
function makeRoutes(readSettings, ctx, getCredentials, describeOwner) {
  /** @param {keyof typeof ROUTES} purpose */
  const route = (purpose, handle, { needsSettings = true } = {}) => ({
    path: ROUTES[purpose],
    methods: ['GET'],
    requestBody: 'buffered',
    fetch: async (request) => {
      const { signal } = request
      let secret = ''
      let readingSettings = needsSettings || purpose === 'settings'
      // A later request failure supersedes a fallback warning. Emit only after cancellation checks.
      let warning = ''
      const noteFailure = (stage, code) => {
        if (typeof stage !== 'string' || !Object.hasOwn(FAILURE_CODES, stage) || !FAILURE_CODES[stage].includes(code)) return
        warning = `[memory-viewer] purpose=${purpose} stage=${stage} code=${code}`
      }
      try {
        signal.throwIfAborted()
        const params = new URL(request.url).searchParams
        let settings = null
        let bank = ''
        if (needsSettings) {
          settings = await readSettings(noteFailure)
          readingSettings = false
          secret = settings.apiToken
          signal.throwIfAborted()
          bank = params.get('bank') || settings.bankId
        }
        const outcome = await handle({
          params,
          settings,
          bank,
          signal,
          noteFailure,
          setSecret: (value) => { secret = value },
          get: (upstreamPath) => apiGet(settings, upstreamPath, { signal, purpose, noteFailure }),
        })
        signal.throwIfAborted()
        if (outcome.body === null || outcome.body === undefined) {
          noteFailure('response', 'empty')
          return await jsonResponse(request, outcome.status === 200 ? 502 : outcome.status, { error: 'empty response from Hindsight' })
        }
        return await jsonResponse(request, outcome.status, outcome.body)
      } catch (error) {
        if (signal.aborted) return cancelledResponse()
        if (error instanceof ResponseShapeError) noteFailure('response', 'invalid_shape')
        else if (readingSettings) noteFailure('settings', 'read')
        else if (purpose === 'instructions') noteFailure('instructions', 'discovery')
        else if (!(error instanceof RequestError)) noteFailure('request', 'unexpected')
        const status = error instanceof RequestError ? error.status : 502
        return await jsonResponse(request, status, { error: redact(error?.message ?? String(error), secret) })
      } finally {
        if (warning && !signal.aborted) {
          try {
            console.warn(warning)
          } catch {
            // A broken stderr must not change the response.
          }
        }
      }
    },
  })

  /** Proxy one upstream GET, normalizing a 200 body with `map`. */
  const proxy = async (get, upstreamPath, map) => {
    const outcome = await get(upstreamPath)
    if (outcome.status !== 200 || outcome.body === null || map === undefined) return outcome
    return { status: 200, body: map(outcome.body) }
  }

  return [
    route('banks', ({ params, settings, get }) => {
      const { limit, offset } = paging(params, 100)
      const query = new URLSearchParams({ limit: String(limit), offset: String(offset) })
      const q = params.get('q')
      if (q !== null && q !== '') query.set('q', q)
      return proxy(get, `/v1/default/banks?${query}`, (body) => ({
        ...body,
        banks: requireArray(body.banks, 'banks').map((bank) => requireRecord(bank, 'bank_id')),
        defaultBank: settings.bankId,
      }))
    }),

    route('overview', async ({ bank, settings, get }) => {
      const stats = await get(`${bankBase(bank)}/stats?refresh=false`)
      if (stats.status !== 200) return stats
      if (typeof stats.body?.total_nodes !== 'number') throw new ResponseShapeError('invalid Hindsight response: missing total_nodes')
      return {
        status: 200,
        body: {
          bank,
          apiUrl: settings.apiUrl,
          stats: stats.body,
        },
      }
    }),

    route('memories', ({ params, bank, get }) => {
      const query = new URLSearchParams()
      for (const key of ['state', 'type', 'q', 'tags_match', 'consolidation_state', 'document_id']) {
        const value = params.get(key)
        if (value !== null && value !== '') query.set(key, value)
      }
      for (const tag of params.getAll('tags')) {
        if (tag !== '') query.append('tags', tag)
      }
      const { limit, offset } = paging(params, 25)
      query.set('limit', String(limit))
      query.set('offset', String(offset))
      return proxy(get, `${bankBase(bank)}/memories/list?${query}`, (body) => normalizeList(body, normalizeMemory))
    }),

    route('memory', ({ params, bank, get }) => {
      const id = requireId(params, 'id')
      return proxy(get, `${bankBase(bank)}/memories/${segment(id)}`, (body) => normalizeMemory(requireRecord(body)))
    }),

    route('documents', ({ params, bank, get }) => {
      const query = new URLSearchParams()
      for (const key of ['q', 'tags_match']) {
        const value = params.get(key)
        if (value !== null && value !== '') query.set(key, value)
      }
      for (const tag of params.getAll('tags')) {
        if (tag !== '') query.append('tags', tag)
      }
      const { limit, offset } = paging(params, 25)
      query.set('limit', String(limit))
      query.set('offset', String(offset))
      return proxy(get, `${bankBase(bank)}/documents?${query}`, (body) => ({
        ...normalizeList(body, normalizeDocument),
        totalIsEstimate: body.total_is_estimate === true,
      }))
    }),

    route('document', ({ params, bank, get }) => {
      const id = requireId(params, 'id')
      return proxy(get, `${bankBase(bank)}/documents/${segment(id)}`, (body) => ({
        ...normalizeDocument(requireRecord(body)),
        originalText: typeof body?.original_text === 'string' ? body.original_text : null,
        nodesByFactType: body?.nodes_by_fact_type ?? null,
        retainParams: body?.retain_params ?? null,
        observationScopes: body?.observation_scopes ?? null,
      }))
    }),

    route('chunks', ({ params, bank, get }) => {
      const id = requireId(params, 'id')
      const { limit, offset } = paging(params, 25)
      return get(`${bankBase(bank)}/documents/${segment(id)}/chunks?limit=${limit}&offset=${offset}`)
    }),

    route('pages', ({ bank, get }) =>
      proxy(get, `${bankBase(bank)}/pages/tree`, (body) => ({
        roots: requireArray(body.roots, 'roots').map((node) => normalizeNode(requireRecord(node))),
      })),
    ),

    route('page', ({ params, bank, get }) => {
      const id = requireId(params, 'id')
      return proxy(get, `${bankBase(bank)}/pages/${segment(id)}`, (page) => ({
        id: requireRecord(page).id,
        name: page.name ?? '',
        description: page.description ?? null,
        tags: Array.isArray(page.tags) ? page.tags : [],
        timestamp: page.timestamp ?? null,
        body: typeof page.body === 'string' ? page.body : null,
        markdown: typeof page.markdown === 'string' ? page.markdown : null,
      }))
    }),

    // Only a live session's directory is accepted, so the browser cannot probe
    // arbitrary paths; anything else falls back to the most recent session.
    route('instructions', async ({ params, signal, noteFailure }) => {
      const directories = listSessionDirectories(ctx, noteFailure)
      const requested = params.get('cwd')
      const cwd = directories.some((entry) => entry.cwd === requested) ? requested : directories[0]?.cwd ?? null
      return { status: 200, body: { cwd, directories, ...(await discoverInstructions(cwd, signal, noteFailure)) } }
    }, { needsSettings: false }),

    route('workspacePolicy', async ({ signal, noteFailure }) => ({
      status: 200, body: { workspaces: await listWorkspacePolicy(ctx, readSettings.readFileConfig, noteFailure, signal) },
    }), { needsSettings: false }),

    // What the settings page needs to draw its fields: the row's own values,
    // what each empty field falls back to, and where the token comes from.
    route('settings', async ({ signal, setSecret, noteFailure }) => {
      const row = readSettings.snapshotRow()
      const ref = readSettings.tokenRef(row.apiTokenEnv)
      const credentials = getCredentials(noteFailure)
      const [loaded, owner] = await Promise.all([
        readSettings.readWithFile(noteFailure, row, credentials),
        describeOwner(ref, noteFailure, credentials),
      ])
      setSecret(loaded.settings.apiToken)
      signal.throwIfAborted()
      return { status: 200, body: { ...readSettings.describe(loaded.file, loaded.settings, row), ...owner } }
    }, { needsSettings: false }),

    // A read-only probe of the saved connection: one bank-list page.
    route('check', async ({ settings, get, noteFailure }) => {
      const outcome = await get('/v1/default/banks?limit=100&offset=0')
      const base = { apiUrl: settings.apiUrl, bankId: settings.bankId }
      if (outcome.status !== 200) {
        const code = outcome.status === 401 || outcome.status === 403 ? 'auth' : typeof outcome.body?.code === 'string' ? outcome.body.code : 'failed'
        return { status: 200, body: { ...base, ok: false, code, error: outcome.body?.error ?? `Hindsight answered ${outcome.status}` } }
      }
      if (!Array.isArray(outcome.body.banks)) {
        noteFailure('response', 'invalid_shape')
        return { status: 200, body: { ...base, ok: false, code: 'failed', error: 'invalid Hindsight response: banks must be an array' } }
      }
      const banks = outcome.body.banks.map((bank) => bank?.bank_id).filter((id) => typeof id === 'string' && id !== '')
      const total = typeof outcome.body.total === 'number' ? outcome.body.total : banks.length
      // Absence only proves something when the page held every bank.
      const bankFound = banks.includes(settings.bankId) ? true : total <= banks.length ? false : null
      return { status: 200, body: { ...base, ok: true, banks, total, bankFound } }
    }),
  ]
}

// --------------------------------------------------------------------- mount ---

/**
 * Mount the viewer route family.
 * @param ctx - Host context carrying the Connection Fetch registry; sessions and credentials are read when present.
 * @param config - row config; volatile fields are live references.
 */
export function apply(ctx, config) {
  const registry = ctx.connection?.fetch
  if (typeof registry?.register !== 'function') {
    throw new Error('memory-viewer requires DSH connection.fetch.register')
  }
  const getCredentials = (noteFailure) => {
    try {
      const service = ctx.get?.('credentials')
      return typeof service?.resolve === 'function' ? service : undefined
    } catch {
      noteFailure('credentials', 'lookup')
      return undefined
    }
  }
  const readSettings = createSettingsReader(config ?? null, getCredentials)
  // The settings form addresses this row by its profile entry id, not by the
  // Include-prefixed fiber id.
  const namespace = ctx.fiber?.entry?.options?.id || 'memory-viewer'

  /** @param {string} ref */
  const describeOwner = async (ref, noteFailure, credentials) => {
    let token = { configured: false, writable: false, source: null }
    if (credentials !== undefined && typeof credentials.describe === 'function') {
      try {
        const info = await credentials.describe(ref)
        token = { configured: info?.configured === true, writable: info?.writable === true, source: typeof info?.source === 'string' ? info.source : null }
      } catch {
        noteFailure('credentials', 'describe')
        // Reported as unconfigured and read-only; the page then offers no write.
      }
    }
    return { namespace, credentials: credentials !== undefined, token }
  }

  // This plugin ships its own settings page; keep the generated form out.
  ctx.inject?.(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber), 'memory-viewer: own settings page')
  })

  // Each registration is an effect of the viewer's Cordis context.
  for (const route of makeRoutes(readSettings, ctx, getCredentials, describeOwner)) {
    registry.register(route)
  }
}
