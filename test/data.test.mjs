import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'
import { api, createDataHooks, createDetailCache } from '../src/client/data.js'
import { ROUTES } from '../shared/routes.js'

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost:3080' })
globalThis.window = dom.window
globalThis.document = dom.window.document
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const originalFetch = globalThis.fetch
const hooks = createDataHooks(React)
const mounted = []
afterEach(async () => {
  for (const { root, container } of mounted.splice(0)) { await act(() => root.unmount()); container.remove() }
  globalThis.fetch = originalFetch
})
const json = body => new Response(JSON.stringify(body))
function mountHook(useHook, initialProps) {
  const container = document.createElement('div')
  document.body.append(container)
  const root = createRoot(container)
  mounted.push({ root, container })
  let value
  const renders = []
  function Probe(props) { value = useHook(props); renders.push(value); return null }
  return {
    get value() { return value }, renders,
    async render(props = initialProps) { await act(async () => { root.render(React.createElement(Probe, props)) }) },
    async unmount() { await act(() => root.unmount()); mounted.splice(mounted.findIndex(x => x.root === root), 1) },
  }
}

// Use deferred responses to force the out-of-order completions that smoke tests miss.
function deferredFetch() {
  const calls = []
  globalThis.fetch = (url, init) => new Promise((resolve, reject) => calls.push({ url: new URL(url), signal: init.signal, resolve: body => resolve(json(body)), reject }))
  return calls
}

test('paging resets A → B → A under real React without requesting an obsolete offset', async () => {
  const hook = mountHook(({ filter }) => hooks.usePaging(filter), { filter: 'A' })
  await hook.render()
  await act(() => hook.value[1](50))
  assert.equal(hook.value[0], 50)
  await hook.render({ filter: 'B' })
  assert.equal(hook.value[0], 0)
  await hook.render({ filter: 'A' })
  assert.equal(hook.value[0], 0)
})

test('a shrinking total recovers to the last valid page, including an empty bank', async () => {
  const hook = mountHook(({ total }) => {
    const [offset, setOffset] = hooks.usePaging('A')
    hooks.usePageBounds({ data: { total }, current: true, loading: false, error: null }, offset, setOffset, 25)
    return [offset, setOffset]
  }, { total: 100 })
  await hook.render()
  await act(() => hook.value[1](75))
  await hook.render({ total: 30 })
  assert.equal(hook.value[0], 25)
  await hook.render({ total: 0 })
  assert.equal(hook.value[0], 0)
})

test('an initial request renders loading once and returning to a pending list still refetches', async () => {
  const calls = deferredFetch()
  const hook = mountHook(({ q }) => hooks.useApi(ROUTES.memories, { q }), { q: 'A' })
  await hook.render()
  assert.equal(hook.value.loading, true)
  assert.equal(hook.renders.length, 1)
  await act(async () => calls[0].resolve({ items: ['first'] }))
  await hook.render({ q: 'B' })
  await hook.render({ q: 'A' })
  assert.equal(calls[1].signal.aborted, true)
  assert.equal(calls.length, 3)
  assert.equal(hook.value.loading, true)
  assert.deepEqual(hook.value.data.items, ['first'])
  await act(async () => calls[2].resolve({ items: ['fresh'] }))
  assert.deepEqual(hook.value.data.items, ['fresh'])
  assert.equal(hook.value.loading, false)
})

test('obsolete responses and unmounted components cannot populate the cache', async () => {
  const calls = deferredFetch()
  const cache = createDetailCache()
  const hook = mountHook(({ id }) => hooks.useApi(ROUTES.memory, { id }, { cache }), { id: 'A' })
  await hook.render()
  await hook.render({ id: 'B' })
  assert.equal(calls[0].signal.aborted, true)
  await act(async () => { calls[1].resolve({ id: 'B' }) })
  await act(async () => { calls[0].resolve({ id: 'A' }) })
  assert.equal(hook.value.data.id, 'B')
  assert.equal(cache.size, 1)
  await hook.render({ id: 'C' })
  await hook.unmount()
  assert.equal(calls[2].signal.aborted, true)
  await act(async () => { calls[2].resolve({ id: 'C' }) })
  assert.equal(cache.size, 1)
})

test('closing a document releases uncached detail and keeps entries within the cache budget', async () => {
  const calls = deferredFetch()
  const cache = createDetailCache(2, 256)
  const hook = mountHook(({ id }) => hooks.useApi(ROUTES.document, id === null ? null : { id }, { cache }), { id: 'doc' })
  await hook.render()
  await act(async () => calls[0].resolve({ originalText: 'x'.repeat(256) }))
  assert.equal(hook.value.data.originalText.length, 256)
  assert.equal(cache.size, 0)

  await hook.render({ id: null })
  await hook.render()
  assert.equal(hook.value.data, null)
  assert.equal(calls.length, 2)
  await act(async () => calls[1].resolve({ originalText: 'short' }))
  await hook.render({ id: null })
  await hook.render()
  assert.equal(hook.value.data.originalText, 'short')
  assert.equal(calls.length, 2)
})

test('estimated totals cannot move a document page that still contains rows', async () => {
  const hook = mountHook(() => {
    const [offset, setOffset] = hooks.usePaging('documents')
    hooks.usePageBounds({ data: { total: 20, totalIsEstimate: true, items: [{ id: 'doc' }] }, current: true, loading: false, error: null }, offset, setOffset, 25)
    return [offset, setOffset]
  }, {})
  await hook.render()
  await act(() => hook.value[1](50))
  assert.equal(hook.value[0], 50)
})

test('inactive tabs defer refresh and returning to a current list does not refetch', async () => {
  const calls = deferredFetch()
  const hook = mountHook(props => hooks.useApi(ROUTES.memories, { bank: 'A' }, props), { active: true, reload: 0 })
  await hook.render()
  await act(async () => { calls[0].resolve({ items: [], total: 0 }) })
  await hook.render({ active: false, reload: 0 })
  await hook.render({ active: true, reload: 0 })
  assert.equal(calls.length, 1)
  await hook.render({ active: false, reload: 1 })
  assert.equal(calls.length, 1)
  await hook.render({ active: true, reload: 1 })
  assert.equal(calls.length, 2)
})

test('debounce cancels older timers, skips idle timers, and releases timers on unmount', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const timers = t.mock.method(globalThis, 'setTimeout')
  const hook = mountHook(({ value }) => hooks.useDebounced(value, 300), { value: '' })
  await hook.render()
  assert.equal(timers.mock.callCount(), 0, 'mount with already-settled value schedules no timer')
  await hook.render({ value: 'a' })
  await act(() => t.mock.timers.tick(200))
  await hook.render({ value: 'ab' })
  await act(() => t.mock.timers.tick(200))
  assert.equal(hook.value, '')
  await act(() => t.mock.timers.tick(100))
  assert.equal(hook.value, 'ab')
  const beforeRevert = timers.mock.callCount()
  await hook.render({ value: 'abc' })
  await hook.render({ value: 'ab' })
  assert.equal(timers.mock.callCount(), beforeRevert + 1, 'reverting to settled value schedules no new timer')
  await hook.render({ value: 'abcd' })
  await hook.unmount()
  await act(() => t.mock.timers.tick(300))
  assert.equal(hook.value, 'ab')
})

test('bank pagination collects all pages, including a server-side limit below requested limit', async () => {
  const offsets = []
  globalThis.fetch = async url => {
    const offset = Number(new URL(url).searchParams.get('offset'))
    offsets.push(offset)
    return json({ defaultBank: 'bank-120', banks: Array.from({ length: Math.min(50, 121 - offset) }, (_, i) => ({ bank_id: `bank-${offset + i}` })), total: 121 })
  }
  const result = await api(ROUTES.banks, { limit: 100 }, new AbortController().signal)
  assert.equal(result.banks.length, 121)
  assert.equal(result.defaultBank, 'bank-120')
  assert.deepEqual(offsets, [0, 50, 100])
})

test('broken bank pagination fails without discarding a saved selection', async () => {
  globalThis.fetch = async () => json({ banks: [{ bank_id: 'A' }], total: 200 })
  await assert.rejects(api(ROUTES.banks, { limit: 100 }, new AbortController().signal), /no progress/)
  globalThis.fetch = async () => new Response('<html>bad gateway</html>')
  await assert.rejects(api(ROUTES.memories, {}, new AbortController().signal), /Invalid JSON/)
})

test('detail cache enforces byte and count budgets and promotes recently read entries', () => {
  const cache = createDetailCache(2, 100)
  cache.set('A', 'first'); cache.set('B', 'second')
  assert.equal(cache.get('A'), 'first')
  cache.set('C', 'third')
  assert.equal(cache.has('B'), false)
  assert.equal(cache.has('A'), true)
  cache.set('huge', 'x'.repeat(100))
  assert.equal(cache.has('huge'), false)
  cache.set('D', 'x'.repeat(35))
  assert.ok(cache.bytes <= 100)
  assert.ok(cache.size <= 2)
  cache.clear()
  assert.equal(cache.bytes, 0)
})

test('detail cache estimates byte budgets without JSON.stringify allocation and handles nested structures', t => {
  const stringify = t.mock.method(JSON, 'stringify')
  const cache = createDetailCache(4, 256)
  cache.set('nested', { a: [1, true, null, { b: 'ok' }] })
  assert.equal(cache.has('nested'), true)
  assert.ok(cache.bytes > 0 && cache.bytes <= 256)
  cache.set('oversized', { text: 'x'.repeat(200) })
  assert.equal(cache.has('oversized'), false)
  // JSON escape expansion (e.g. quotes, backslashes, newlines, control chars, lone surrogates) counts against budget.
  cache.set('escaped', { text: '\n'.repeat(60) })
  assert.equal(cache.has('escaped'), false)
  cache.set('lone-surrogates', { text: '\ud800'.repeat(60) })
  assert.equal(cache.has('lone-surrogates'), false)
  // Valid surrogate pairs stay 2 UTF-16 code units (not expanded to \uXXXX).
  cache.set('emoji-pair', { text: '😀'.repeat(20) })
  assert.equal(cache.has('emoji-pair'), true)
  // Deeply nested or cyclic payloads are rejected safely without overflowing.
  const cycle = {}
  cycle.self = cycle
  cache.set('cycle', cycle)
  assert.equal(cache.has('cycle'), false)
  assert.equal(stringify.mock.callCount(), 0)
})
