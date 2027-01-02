import { ROUTES } from '../../shared/routes.js'

/** @typedef {Record<string, string | number | undefined | null | string[]>} Params */
/** @typedef {{data: any, error: string | null, status: number | null, loading: boolean, current: boolean}} Result */

class HttpError extends Error {
  /** @param {number} status @param {string} message */
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/**
 * UTF-16 byte width of a JSON-serialized string (including surrounding quotes
 * and escape expansion for `"`, `\`, and control characters), bailing out early
 * once `byteLimit` is exceeded.
 * @param {string} str
 * @param {number} byteLimit
 * @returns {number}
 */
function estimateJsonStringBytes(str, byteLimit) {
  let bytes = 4 // opening and closing quotes
  if (bytes > byteLimit) return bytes
  const len = str.length
  // Fast upper-bound rejection: each code unit contributes at least 2 bytes.
  if (bytes + len * 2 > byteLimit) return bytes + len * 2
  for (let i = 0; i < len; i++) {
    const code = str.charCodeAt(i)
    if (code === 34 || code === 92 || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) {
      bytes += 4
    } else if (code < 32) {
      bytes += 12 // \u00xx
    } else if (code >= 0xd800 && code <= 0xdfff) {
      // Valid surrogate pair serializes as 2 UTF-16 code units (4 bytes); lone surrogates escape to \uXXXX (12 bytes).
      if (code <= 0xdbff && i + 1 < len) {
        const next = str.charCodeAt(i + 1)
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4
          i++
          if (bytes > byteLimit) return bytes
          continue
        }
      }
      bytes += 12
    } else {
      bytes += 2
    }
    if (bytes > byteLimit) return bytes
  }
  return bytes
}

/**
 * Conservative UTF-16 byte estimate for a JSON-compatible value, bailing out
 * early once `limit` is exceeded so large payloads avoid allocating a full
 * `JSON.stringify` copy just to check or measure cache budget.
 * @param {unknown} value
 * @param {number} limit
 * @param {number} [depth]
 * @returns {number}
 */
function estimateJsonBytes(value, limit, depth = 0) {
  if (depth > 64) return limit + 1
  if (value === null || value === undefined) return 8
  const type = typeof value
  if (type === 'string') return estimateJsonStringBytes(/** @type {string} */ (value), limit)
  if (type === 'number') return Number.isFinite(/** @type {number} */ (value)) ? String(value).length * 2 : 8
  if (type === 'boolean') return value ? 8 : 10
  if (type !== 'object') return 0
  let total = 4
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      total += estimateJsonBytes(value[i], limit - total, depth + 1) + 2
      if (total > limit) return total
    }
    return total
  }
  const record = /** @type {Record<string, unknown>} */ (value)
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue
    const prop = record[key]
    if (prop === undefined) continue
    total += estimateJsonStringBytes(key, limit - total) + 4
    if (total > limit) return total
    total += estimateJsonBytes(prop, limit - total, depth + 1)
    if (total > limit) return total
  }
  return total
}

/**
 * A small LRU cache bounded by both entry count and estimated retained text size.
 * The UTF-16 byte estimate is a conservative budget for text, not a heap measurement.
 */
export function createDetailCache(maxEntries = 200, maxBytes = 8 * 1024 * 1024) {
  const entries = new Map()
  let bytes = 0
  const remove = (key) => {
    const entry = entries.get(key)
    if (entry) { bytes -= entry.bytes; entries.delete(key) }
  }
  return {
    get size() { return entries.size },
    get bytes() { return bytes },
    has: (key) => entries.has(key),
    get(key) {
      const entry = entries.get(key)
      if (!entry) return undefined
      entries.delete(key)
      entries.set(key, entry)
      return entry.value
    },
    set(key, value) {
      remove(key)
      const keyBytes = key.length * 2
      if (keyBytes > maxBytes) return
      const size = keyBytes + estimateJsonBytes(value, maxBytes - keyBytes)
      if (size > maxBytes) return
      entries.set(key, { value, bytes: size })
      bytes += size
      while (entries.size > maxEntries || bytes > maxBytes) remove(entries.keys().next().value)
    },
    clear() { entries.clear(); bytes = 0 },
  }
}

/** One same-origin request; successful but malformed payloads are still failures. */
async function getJson(path, params, signal) {
  const url = new URL(path, window.location.origin)
  for (const [key, value] of Object.entries(params ?? {})) {
    if (value === undefined || value === null || value === '') continue
    for (const item of Array.isArray(value) ? value : [value]) url.searchParams.append(key, String(item))
  }
  const response = await fetch(url, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' }, signal })
  let body
  try { body = await response.json() } catch { throw new Error(`Invalid JSON response (HTTP ${response.status})`) }
  if (!response.ok) throw new HttpError(response.status, typeof body?.error === 'string' ? body.error : `HTTP ${response.status}`)
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid response object')
  return body
}

/** Fetch every bank before using absence from the list to invalidate a selection. */
export async function api(path, params, signal) {
  const first = await getJson(path, params, signal)
  if (path !== ROUTES.banks) return first
  const banks = new Map()
  let page = first
  let offset = Number(params?.offset ?? 0)
  const limit = Number(params?.limit ?? 100)
  for (;;) {
    if (!Array.isArray(page.banks)) throw new Error('Invalid bank list')
    const before = banks.size
    for (const bank of page.banks) {
      if (typeof bank?.bank_id !== 'string' || bank.bank_id === '') throw new Error('Invalid bank entry')
      banks.set(bank.bank_id, bank)
    }
    offset += page.banks.length
    // A reported total takes precedence over page size (servers may cap the limit).
    const total = Number.isFinite(page.total) ? page.total : null
    if (total !== null ? offset >= total : page.banks.length < limit) break
    if (banks.size === before) throw new Error('Bank pagination made no progress; retry the request')
    page = await getJson(path, { ...params, offset, limit }, signal)
  }
  return { ...first, banks: [...banks.values()], total: banks.size, offset: 0 }
}

const IDLE = { key: null, data: null, error: null, status: null, loading: false }
const IDLE_RESULT = { data: null, error: null, status: null, loading: false, current: false }

/** Injectable React keeps the bundle using the Host's instance and hooks testable.
 * @param {typeof import('react')} React
 */
export function createDataHooks(React) {
  const { useState, useEffect, useCallback, useRef } = React

  /**
   * Retain the last list while loading, but never allow an obsolete request to
   * update state or the cache. Inactive tabs defer refreshes until revisited.
   * @param {string} path
   * @param {Params | null} params
   * @param {{reload?: string | number, cache?: ReturnType<typeof createDetailCache>, active?: boolean}} [options]
   * @returns {Result}
   */
  function useApi(path, params, options) {
    const cache = options?.cache
    const active = options?.active !== false
    const key = params === null ? null : `${path}?${JSON.stringify(params)}#${options?.reload ?? ''}`
    const [state, setState] = useState(/** @type {Omit<Result, 'current'> & {key: string | null}} */ (IDLE))
    const paramsRef = useRef(params)
    paramsRef.current = params
    useEffect(() => {
      if (key === null) {
        setState(IDLE)
        return
      }
      if (!active || cache?.has(key)) return
      // Tab visibility alone must not refetch a settled request.
      if (state.key === key && !state.loading) return
      const controller = new AbortController()
      // A missing key already reports loading. Only invalidate a settled result (including A → B → A).
      setState((previous) => previous.key === null || previous.loading
        ? previous
        : { ...previous, error: null, status: null, loading: true })
      api(path, paramsRef.current, controller.signal).then((data) => {
        if (controller.signal.aborted) return
        cache?.set(key, data)
        setState({ key, data, error: null, status: null, loading: false })
      }).catch((error) => {
        if (controller.signal.aborted) return
        setState({ key, data: null, error: error?.message ?? String(error), status: error instanceof HttpError ? error.status : null, loading: false })
      })
      return () => controller.abort()
    }, [key, active, cache])
    if (key === null) return IDLE_RESULT
    const cached = cache?.get(key)
    if (cached !== undefined) return { data: cached, error: null, status: null, loading: false, current: true }
    const current = state.key === key
    return { data: state.data, error: current ? state.error : null, status: current ? state.status : null, loading: !current || state.loading, current }
  }

  function useDebounced(value, delay) {
    const [settled, setSettled] = useState(value)
    useEffect(() => {
      if (Object.is(settled, value)) return
      const timer = setTimeout(() => setSettled(value), delay)
      return () => clearTimeout(timer)
    }, [value, delay, settled])
    return settled
  }

  /** Reset the stored filter identity too, so A → B → A cannot restore A's offset.
   * @returns {[number, (next: number) => void]}
   */
  function usePaging(filterKey) {
    const [paging, setPaging] = useState({ filterKey, offset: 0 })
    if (paging.filterKey !== filterKey) setPaging({ filterKey, offset: 0 })
    const offset = paging.filterKey === filterKey ? paging.offset : 0
    const setOffset = useCallback((next) => setPaging({ filterKey, offset: next }), [filterKey])
    return [offset, setOffset]
  }

  /** Recover if external writes have removed the page currently being viewed. */
  function usePageBounds(request, offset, setOffset, pageSize) {
    const total = request.data?.total
    const hasEstimatedRows = request.data?.totalIsEstimate === true && request.data?.items?.length > 0
    useEffect(() => {
      if (!request.current || request.loading || request.error || !Number.isFinite(total)) return
      // An estimate can undercount; actual rows prove this page still exists.
      if (hasEstimatedRows) return
      const lastOffset = Math.max(0, Math.ceil(total / pageSize) - 1) * pageSize
      if (offset > lastOffset) setOffset(lastOffset)
    }, [request.current, request.loading, request.error, total, hasEstimatedRows, offset, setOffset, pageSize])
  }

  return { useApi, useDebounced, usePaging, usePageBounds }
}
