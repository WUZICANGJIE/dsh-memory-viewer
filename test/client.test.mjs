import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import React, { act } from 'react'
import { JSDOM } from 'jsdom'
// react-dom detects input-event support when first loaded; give it a DOM first.
const bootstrap = new JSDOM('<!doctype html><html><body></body></html>')
globalThis.window = bootstrap.window
globalThis.document = bootstrap.window.document
const { createRoot } = await import('react-dom/client')
import { MEMORY, MEMORY_2, DOCUMENT, PAGE, INSTRUCTIONS } from './support/fixtures.mjs'

const SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const h = React.createElement
const cleanups = []
globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

// Host primitives are substituted; React, DOM reconciliation, keys and effects are real.
const primitives = new Proxy({
  Button: ({ variant, size, icon, children, ...props }) => h('button', { ...props, 'data-size': size, 'data-variant': variant }, icon, children),
  Input: ({ icon, ...props }) => h('span', null, icon, h('input', props)),
  Tag: ({ children }) => h('span', null, children),
  Pill: ({ active, children, ...props }) => h('button', { ...props, 'data-active': active }, children),
  Tooltip: ({ label, children }) => React.cloneElement(children, { 'data-tooltip': label }),
  SegmentedTabs: ({ items, onChange, value, label, className }) => h('div', { className, role: 'tablist', 'aria-label': label }, items.map(item => h('button', { key: item.value, id: item.id, role: 'tab', 'aria-controls': item.panelId, 'aria-selected': value === item.value, onClick: () => onChange(item.value) }, item.label))),
  Menu: ({ anchor, items, onSelect }) => h('div', null, anchor, items.map(item => h('button', { key: item.id, role: 'menuitem', onClick: () => onSelect(item.id) }, item.label))),
  StateDot: ({ state }) => h('span', { 'data-state': state }),
  MarkdownText: ({ text }) => h('div', { 'data-markdown': text }, text),
}, { get: (target, key) => key in target ? target[key] : String(key).startsWith('Icon') ? ({ size }) => h('svg', { width: size, 'data-icon': key }) : undefined })

async function mount({
  savedBank, seenDefault, defaultBank = 'B', bankCount = 2, banksDown = false,
  resolvePrimitives = () => primitives, locale = 'en', pageRoots = [], createElement = h, documentData = DOCUMENT, memoryItems, wrap = node => node,
} = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', { url: 'http://localhost:3080', runScripts: 'outside-only' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  if (savedBank) dom.window.localStorage.setItem('dsh-memory-viewer.bank', savedBank)
  if (seenDefault) dom.window.localStorage.setItem('dsh-memory-viewer.defaultBank', seenDefault)
  const banks = Array.from({ length: bankCount }, (_, i) => ({ bank_id: bankCount === 2 ? ['A', 'B'][i] : `bank-${i}`, fact_count: 60 }))
  const requests = []
  let total = 60
  let plugin, moduleId, Component, Icon
  const disposers = []
  dom.window.fetch = async input => {
    const url = new URL(input)
    requests.push(url)
    const bank = url.searchParams.get('bank')
    const id = url.searchParams.get('id')
    const offset = Number(url.searchParams.get('offset'))
    let body
    const route = url.pathname.split('/').at(-1)
    if (banksDown && route !== 'instructions') return { ok: false, status: 502, json: async () => ({ error: 'cannot reach Hindsight' }) }
    switch (route) {
      case 'banks': body = { banks: banks.slice(offset, offset + 100), total: banks.length, defaultBank }; break
      case 'overview': body = { bank, stats: { total_nodes: memoryItems ? memoryItems.length : total, total_documents: 1, total_observations: memoryItems ? 1 : 0 } }; break
      case 'memories': body = memoryItems
        ? { items: memoryItems, total: memoryItems.length }
        : { items: Array.from({ length: Math.max(0, Math.min(25, total - offset)) }, (_, i) => ({ ...MEMORY, id: `${bank}-m-${offset+i}` })), total }; break
      case 'memory': body = memoryItems?.find(item => item.id === id) ?? { ...MEMORY, id, documentId: `${bank}-doc` }; break
      case 'documents': body = { items: [{ ...DOCUMENT, id: `${bank}-doc` }], total: 1 }; break
      case 'document': body = { ...documentData, id }; break
      case 'pages': body = { roots: pageRoots }; break
      case 'page': body = { ...PAGE, id }; break
      case 'instructions': body = { ...INSTRUCTIONS, cwd: url.searchParams.get('cwd') ?? INSTRUCTIONS.cwd }; break
      default: throw new Error(`Unexpected ${url}`)
    }
    return { ok: true, status: 200, json: async () => body }
  }
  dom.window.__ModuleLoader__ = { load: definition => {
    moduleId = definition.id
    plugin = definition.factory(name => {
      if (name === 'react') return createElement === h ? React : { ...React, createElement }
      assert.equal(name, '@deepseek-ai/dsh-client-ui-primitives')
      return resolvePrimitives()
    })
  } }
  dom.window.eval(SOURCE)
  let dictionaries
  const ctx = {
    effect: fn => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    locale: {
      register: (_ns, value) => { dictionaries = value; return () => {} },
      bind: () => (key, params) => (dictionaries[locale][key] ?? key).replace(/\{(\w+)\}/g, (match, key) => params?.[key] ?? match),
    },
    slots: {
      inject: (_name, callback) => { callback(); return () => {} },
      register: (registration, component) => {
        if (registration.name === 'main') Component = component
        if (registration.name === 'sidebar.panellist') Icon = component
        return () => {}
      },
    },
  }
  plugin.apply(ctx)
  const root = createRoot(document.querySelector('main'))
  cleanups.push(async () => { await act(() => root.unmount()); for (const dispose of disposers.reverse()) dispose(); dom.window.close() })
  assert.ok(Component, 'main panel remains registered')
  assert.ok(Icon, 'sidebar entry remains registered')
  await act(async () => { root.render(wrap(h(React.Fragment, null, h('div', { id: 'sidebar-icon' }, h(Icon, { size: 18 })), h(Component)))) })
  const active = () => document.querySelector('.hv-pane[data-active="true"]')
  const button = label => [...active().querySelectorAll('button')].find(x => x.textContent === label || x.getAttribute('aria-label') === label)
  return {
    plugin, moduleId, requests, active, button,
    set total(value) { total = value },
    async setLocale(next) {
      locale = next
      await act(async () => { root.render(wrap(h(React.Fragment, null, h('div', { id: 'sidebar-icon' }, h(Icon, { size: 18 })), h(Component)))) })
    },
    async click(label) { const element = button(label); assert.ok(element, `button ${label} exists`); await act(async () => element.click()) },
    async row() { await act(async () => active().querySelector('.hv-row').click()) },
    last: route => requests.filter(url => url.pathname.endsWith('/'+route)).at(-1),
  }
}

test('missing primitives keep the sidebar icon and a localized compatibility message', async () => {
  const viewer = await mount({ locale: 'zh', resolvePrimitives: () => { throw new Error('module not exposed') } })
  const icon = document.querySelector('#sidebar-icon svg')
  assert.equal(icon?.getAttribute('stroke'), 'currentColor')
  assert.equal(icon?.getAttribute('width'), '18')
  assert.ok(icon.querySelector('path'))
  assert.match(document.querySelector('[role="alert"]').textContent, /当前 DSH 版本缺少/)
  assert.equal(viewer.requests.length, 0, 'fallback does not mount the data-fetching panel')
})

test('incomplete or empty primitive exports use the same native-only fallback', async () => {
  for (const module of [null, undefined, {}, { ...primitives, Button: undefined }, { ...primitives, IconChevronDownOutlineRegular: undefined }]) {
    const viewer = await mount({ resolvePrimitives: () => module })
    assert.match(document.querySelector('[role="alert"]').textContent, /UI components unavailable/)
    assert.equal(viewer.requests.length, 0)
    await cleanups.pop()()
  }
})

test('only a missing sidebar glyph keeps the working panel and uses a local glyph', async () => {
  const module = new Proxy(primitives, { get: (target, key) => key === 'IconDatabaseOutlineRegular' ? undefined : target[key] })
  const viewer = await mount({ resolvePrimitives: () => module })
  assert.ok(viewer.active())
  assert.ok(viewer.last('memories'))
  assert.equal(document.querySelector('[role="alert"]'), null)
  assert.equal(document.querySelector('#sidebar-icon svg')?.getAttribute('stroke'), 'currentColor')
})

test('memo and forwardRef primitive exports are accepted', async () => {
  const module = new Proxy(primitives, { get: (target, key) => {
    if (key === 'Button') return React.forwardRef((props, ref) => h(target.Button, { ...props, ref }))
    if (key === 'IconDatabaseOutlineRegular') return React.memo(() => h('svg', { 'data-host-icon': true }))
    return target[key]
  } })
  const viewer = await mount({ resolvePrimitives: () => module })
  assert.ok(viewer.active())
  assert.ok(document.querySelector('#sidebar-icon [data-host-icon]'))
})

test('panel renders overview counters, details, page tree, handoffs, state filter, kept-alive detail, and refresh dot', async t => {
  const pageRoots = [{
    id: 'folder-1', kind: 'folder', name: 'Architecture', description: null, timestamp: null, isStale: false,
    children: [{ ...PAGE, kind: 'page', isStale: true, children: [] }],
  }]
  const viewer = await mount({ memoryItems: [MEMORY, MEMORY_2], pageRoots })
  assert.equal(viewer.moduleId, 'dsh-memory-viewer')
  assert.deepEqual([...viewer.plugin.inject], ['slots', 'locale'])
  const sidebarIcon = document.querySelector('#sidebar-icon svg')
  assert.equal(sidebarIcon?.getAttribute('data-icon'), 'IconDatabaseOutlineRegular')
  assert.equal(sidebarIcon?.getAttribute('width'), '18')
  assert.equal(viewer.active().querySelector('.hv-pageTitle')?.textContent, 'Memory')
  const stats = viewer.active().querySelector('.hv-stats')?.textContent ?? ''
  assert.match(stats, /2 memories/)
  assert.match(stats, /1 documents/)
  assert.match(stats, /1 observations/)
  assert.match(viewer.active().textContent, /bearer token never reaches the browser/)
  assert.match(viewer.active().textContent, /world/)
  assert.match(viewer.active().textContent, /observation/)

  await viewer.row()
  const detailText = viewer.active().querySelector('aside')?.textContent ?? ''
  assert.match(detailText, /proxies Hindsight on the Host/)
  assert.match(detailText, /Hindsight/)
  assert.match(detailText, /source:chat/)
  assert.match(detailText, /Open document/)
  assert.match(detailText, /doc-1/)

  await viewer.click('Pages')
  const pagesText = viewer.active().textContent ?? ''
  assert.match(pagesText, /Architecture/)
  assert.match(pagesText, /Key decisions/)
  assert.match(pagesText, /stale/)
  await viewer.row()
  const pageDetail = viewer.active().querySelector('aside')
  assert.match(pageDetail?.textContent ?? '', /Key decisions/)
  assert.equal(pageDetail?.querySelector('[data-markdown]')?.getAttribute('data-markdown'), PAGE.body)

  const beforeReturn = viewer.requests.filter(url => url.pathname.endsWith('/memories')).length
  await viewer.click('Memories')
  assert.equal(viewer.requests.filter(url => url.pathname.endsWith('/memories')).length, beforeReturn)
  assert.match(viewer.active().querySelector('aside')?.textContent ?? '', /proxies Hindsight on the Host/)

  // Same-bank handoff: memory detail -> source document -> memories for that document clears the old detail.
  await viewer.click('Open document')
  assert.equal(viewer.last('document')?.searchParams.get('id'), 'doc-1')
  assert.match(viewer.active().querySelector('aside')?.textContent ?? '', /assistant: hi there/)
  assert.equal(document.querySelectorAll('.hv-pane[role="tabpanel"]').length, 3)
  assert.equal(document.querySelectorAll('.hv-pane[data-active="true"]').length, 1)
  await viewer.click('Memories from this document')
  assert.equal(viewer.last('memories')?.searchParams.get('document_id'), 'doc-1')
  assert.match(viewer.active().querySelector('.hv-docFilter')?.textContent ?? '', /doc-1/)
  assert.equal(viewer.active().querySelector('aside'), null)

  await viewer.click('Invalidated')
  assert.equal(viewer.last('memories')?.searchParams.get('state'), 'invalidated')

  t.mock.timers.enable({ apis: ['setTimeout'] })
  assert.equal(viewer.button('Refresh').disabled, false)
  await viewer.click('Refresh')
  assert.equal(viewer.button('Refresh').disabled, true)
  assert.ok(viewer.button('Refresh').querySelector('[data-state="ongoing"]'))
  await act(() => t.mock.timers.runAll())
  assert.equal(viewer.button('Refresh').disabled, false)
})

test('bank switch during a suspended tab transition keeps an active pane visible', async () => {
  const gate = Promise.withResolvers()
  let suspendDocuments = true
  let suspended = false
  const suspending = new Proxy(primitives, {
    get: (target, key) => {
      if (key === 'Input') return (props) => {
        if (suspendDocuments && props.placeholder === 'Filter document id or text') {
          suspended = true
          throw gate.promise
        }
        return target.Input(props)
      }
      return target[key]
    },
  })
  const viewer = await mount({
    savedBank: 'B',
    resolvePrimitives: () => suspending,
    wrap: node => h(React.Suspense, { fallback: null }, node),
  })
  assert.equal(viewer.active()?.getAttribute('aria-label'), 'Memories')

  await act(async () => {
    React.startTransition(() => {
      viewer.button('Documents').click()
    })
  })
  assert.equal(suspended, true, 'Documents tab transition actually suspended')
  assert.equal(document.querySelectorAll('.hv-pane[data-active="true"]').length, 1)
  assert.equal(viewer.active()?.getAttribute('aria-label'), 'Memories')

  await viewer.click('A (60)')
  assert.equal(document.querySelectorAll('.hv-pane[data-active="true"]').length, 1, 'an active pane remains visible while the transition is suspended')
  assert.equal(viewer.active()?.getAttribute('aria-label'), 'Memories')

  suspendDocuments = false
  await act(async () => { gate.resolve() })
  assert.equal(document.querySelectorAll('.hv-pane[data-active="true"]').length, 1, 'a single active pane remains visible after the transition resumes')
  assert.equal(viewer.active()?.getAttribute('aria-label'), 'Documents')
  assert.equal(viewer.last('documents')?.searchParams.get('bank'), 'A')
})

test('section and view tabs reserve the alternate weight without duplicating their labels', async () => {
  const viewer = await mount()
  await viewer.click('Instructions')
  await viewer.row()
  for (const locale of ['en', 'zh']) {
    if (locale === 'zh') await viewer.setLocale(locale)
    const tabs = viewer.active().querySelectorAll('[role="tab"]')
    assert.equal(tabs.length, 6)
    for (const tab of tabs) {
      const reserve = tab.querySelector('[aria-hidden="true"][data-label]')
      assert.equal(reserve?.dataset.label, tab.textContent)
      assert.equal(reserve.textContent, '')
      const style = window.getComputedStyle(reserve)
      assert.equal(style.visibility, 'hidden')
      assert.equal(style.fontWeight, tab.getAttribute('aria-selected') === 'true' ? '400' : '500')
      assert.equal(window.getComputedStyle(reserve.parentElement).display, 'inline-grid')
    }
  }
})

test('kept-alive tab headers have unique IDs and point to the correct panels', async () => {
  const viewer = await mount()
  await viewer.click('Documents')
  await viewer.click('Pages')
  await viewer.click('Instructions')
  const tabs = [...document.querySelectorAll('[role="tab"]')]
  assert.equal(new Set(tabs.map(tab => tab.id)).size, tabs.length)
  for (const tab of tabs) {
    assert.ok(tab.id)
    const pane = document.getElementById(tab.getAttribute('aria-controls'))
    assert.equal(pane?.getAttribute('role'), 'tabpanel')
    assert.equal(pane?.getAttribute('aria-label'), tab.textContent)
  }
})

test('the configured default bank wins over the first returned bank', async () => {
  const viewer = await mount()
  assert.equal(viewer.last('memories').searchParams.get('bank'), 'B')
  assert.equal(window.localStorage.getItem('dsh-memory-viewer.bank'), 'B')
})

test('tab headers share one bank menu per response and refresh replaces it', async () => {
  const menus = new Set()
  const viewer = await mount({ createElement(type, props, ...children) {
    if (props?.items?.[0]?.id === 'A') menus.add(props.items)
    return h(type, props, ...children)
  } })
  await viewer.click('Documents')
  await viewer.click('Pages')
  await viewer.click('A (60)')
  assert.equal(viewer.last('pages').searchParams.get('bank'), 'A')
  assert.equal(menus.size, 1)
  await viewer.click('Refresh')
  assert.equal(menus.size, 2)
})

test('a saved bank beyond page one remains selected after all banks load', async () => {
  const viewer = await mount({ savedBank: 'bank-120', defaultBank: 'bank-0', bankCount: 121 })
  assert.equal(viewer.last('memories').searchParams.get('bank'), 'bank-120')
  assert.equal(window.localStorage.getItem('dsh-memory-viewer.bank'), 'bank-120')
  assert.equal(viewer.requests.filter(url => url.pathname.endsWith('/banks')).length, 2)
  assert.ok(viewer.button('bank-120 (60)'))
})

test('a default bank changed in settings wins once over the remembered bank', async () => {
  const first = await mount({ savedBank: 'A' })
  assert.equal(first.last('memories').searchParams.get('bank'), 'A', 'a first visit keeps the remembered choice')
  assert.equal(window.localStorage.getItem('dsh-memory-viewer.defaultBank'), 'B')
  await cleanups.pop()()
  const changed = await mount({ savedBank: 'A', seenDefault: 'A' })
  assert.equal(changed.last('memories').searchParams.get('bank'), 'B')
  assert.equal(window.localStorage.getItem('dsh-memory-viewer.bank'), 'B')
  await cleanups.pop()()
  const settled = await mount({ savedBank: 'A', seenDefault: 'B' })
  assert.equal(settled.last('memories').searchParams.get('bank'), 'A', 'an unchanged default does not override the choice')
})

test('source expansion stays local and leaves long JSON exact and keyboard scrollable', async () => {
  const originalText = 'a'.repeat(4000) + '最后一行'
  const metadata = { 'a.b': ['"quoted"\n', null, { deep: originalText }], rows: Array(250).fill('value') }
  const viewer = await mount({ documentData: { ...DOCUMENT, originalText, metadata } })
  await viewer.click('Documents')
  await viewer.row()
  const before = viewer.requests.length
  const detail = viewer.active().querySelector('.hv-detail')
  for (const [label, expanded] of [['Show all', false], ['Show less', true], ['展开全部', false]]) {
    if (label === '展开全部') await viewer.setLocale('zh')
    const toggle = viewer.button(label)
    assert.equal(toggle.dataset.size, 'sm')
    assert.equal(toggle.getAttribute('aria-expanded'), String(expanded))
    const [source, json, retain] = detail.querySelectorAll('pre')
    assert.equal(toggle.getAttribute('aria-controls'), source.id)
    assert.equal(source.textContent, expanded ? originalText : `${originalText.slice(0, 4000)}…`)
    assert.equal(json.textContent, JSON.stringify(metadata, null, 2))
    assert.equal(json.childElementCount, 0)
    assert.equal(json.tabIndex, 0)
    assert.equal(retain.textContent, JSON.stringify(DOCUMENT.retainParams, null, 2))
    await viewer.click(label)
  }
  assert.equal(viewer.requests.length, before)
})

test('switching banks clears both document detail and document-to-memory handoffs', async () => {
  const viewer = await mount({ savedBank: 'A' })
  await viewer.row()
  await viewer.click('Open document')
  assert.equal(viewer.last('document').searchParams.get('id'), 'A-doc')
  await viewer.click('B (60)')
  assert.equal(viewer.active().querySelector('aside'), null)
  assert.ok(!viewer.requests.some(url => url.pathname.endsWith('/document') && url.searchParams.get('bank') === 'B'))
  await viewer.row()
  await viewer.click('Memories from this document')
  assert.equal(viewer.last('memories').searchParams.get('document_id'), 'B-doc')
  await viewer.click('A (60)')
  assert.equal(viewer.last('memories').searchParams.get('document_id'), null)
  assert.equal(viewer.active().querySelector('.hv-docFilter'), null)
})

test('compact host actions retain localized tooltips and close details without refetching', async () => {
  const viewer = await mount()
  await viewer.row()
  for (const label of ['Refresh', 'Next', 'Close', 'Bank']) {
    const action = viewer.button(label)
    assert.equal(action.dataset.size, 'sm', label)
    assert.equal(action.dataset.variant, 'ghost', label)
    assert.equal(action.dataset.tooltip, label)
  }
  const before = viewer.requests.length
  await viewer.setLocale('zh')
  assert.equal(viewer.button('关闭').dataset.tooltip, '关闭')
  await viewer.click('关闭')
  assert.ok(!viewer.active().querySelector('.hv-detail'))
  assert.equal(viewer.requests.length, before)
})

test('type pills keep pressed and visual states in sync with one request per change', async () => {
  const viewer = await mount()
  const group = viewer.active().querySelector('[role="group"][aria-label="Type"]')
  const start = viewer.requests.length
  for (const [label, type] of [['World', 'world'], ['World', 'world'], ['All types', null]]) {
    await viewer.click(label)
    assert.equal(viewer.last('memories').searchParams.get('type'), type)
    for (const pill of group.querySelectorAll('button')) {
      assert.equal(pill.dataset.active, String(pill.textContent === label))
      assert.equal(pill.getAttribute('aria-pressed'), pill.dataset.active)
    }
  }
  assert.equal(viewer.requests.length - start, 2)
})

test('filter changes and refreshed totals keep pagination valid in the full panel', async () => {
  const viewer = await mount()
  await viewer.click('Next'); await viewer.click('Next')
  assert.equal(viewer.last('memories').searchParams.get('offset'), '50')
  const start = viewer.requests.length
  await viewer.click('World')
  assert.equal(viewer.last('memories').searchParams.get('offset'), '0')
  await viewer.click('All types')
  assert.equal(viewer.last('memories').searchParams.get('offset'), '0')
  assert.ok(viewer.requests.slice(start).filter(url => url.pathname.endsWith('/memories')).every(url => url.searchParams.get('offset') === '0'))
  await viewer.click('Next'); await viewer.click('Next')
  viewer.total = 20
  await viewer.click('Refresh')
  assert.equal(viewer.last('memories').searchParams.get('offset'), '0')
  assert.equal(viewer.active().querySelectorAll('.hv-row').length, 20)
})

test('a retired memory refreshes only the current list without retrying the old ID', async () => {
  const viewer = await mount({ locale: 'zh' })
  const fetch = window.fetch
  const missingId = 'B-m-0'
  let replaced = false
  window.fetch = async (url, options) => {
    const response = await fetch(url, options)
    if (url.pathname.endsWith('/memory') && url.searchParams.get('id') === missingId) {
      replaced = true
      return { ok: false, status: 404, json: async () => ({ error: `Memory unit '${missingId}' not found` }) }
    }
    if (replaced && url.pathname.endsWith('/memories')) {
      const body = await response.json()
      body.items[0] = { ...body.items[0], id: 'B-replacement', text: 'Updated memory' }
      return { ...response, json: async () => body }
    }
    return response
  }
  const start = viewer.requests.length
  await viewer.row()
  assert.match(viewer.active().querySelector('aside').textContent, /这条记忆已不存在或已被替换/)
  assert.match(viewer.active().querySelector('.hv-row').textContent, /Updated memory/)
  assert.deepEqual(viewer.requests.slice(start).map(url => url.pathname.split('/').at(-1)), ['memory', 'memories'])
  await viewer.row()
  assert.equal(viewer.last('memory').searchParams.get('id'), 'B-replacement')
  assert.equal(viewer.active().querySelector('aside [role="status"]'), null)
})

test('a server failure opening memory detail remains a generic error', async () => {
  const viewer = await mount()
  const fetch = window.fetch
  window.fetch = async (url, options) => {
    const response = await fetch(url, options)
    if (!url.pathname.endsWith('/memory')) return response
    return { ok: false, status: 502, json: async () => ({ error: 'Hindsight unavailable' }) }
  }
  const start = viewer.requests.length
  await viewer.row()
  assert.match(viewer.active().querySelector('aside [role="alert"]').textContent, /Hindsight unavailable/)
  assert.equal(viewer.requests.length - start, 1)
})

test('a late memory 404 after closing detail does not refresh the list', async () => {
  const viewer = await mount()
  const fetch = window.fetch
  const { promise, resolve } = Promise.withResolvers()
  let signal
  window.fetch = (url, options) => {
    const response = fetch(url, options)
    if (!url.pathname.endsWith('/memory')) return response
    signal = options.signal
    return promise
  }
  const start = viewer.requests.length
  await viewer.row()
  assert.ok(signal)
  await viewer.click('Close')
  assert.equal(signal.aborted, true)
  await act(async () => resolve({ ok: false, status: 404, json: async () => ({ error: 'Memory unit not found' }) }))
  assert.equal(viewer.active().querySelector('aside'), null)
  assert.equal(viewer.requests.length - start, 1)
})

test('refresh leaves hidden tabs idle and revisiting them fetches the new data once', async () => {
  const viewer = await mount()
  await viewer.click('Documents')
  await viewer.click('Pages')
  await viewer.click('Memories')
  const start = viewer.requests.length
  await viewer.click('Refresh')
  let newRequests = viewer.requests.slice(start)
  assert.ok(!newRequests.some(url => /\/(documents|pages)$/.test(url.pathname)))
  await viewer.click('Documents')
  newRequests = viewer.requests.slice(start)
  assert.equal(newRequests.filter(url => url.pathname.endsWith('/documents')).length, 1)
  await viewer.click('Memories'); await viewer.click('Documents')
  assert.equal(viewer.requests.slice(start).filter(url => url.pathname.endsWith('/documents')).length, 1)
})

test('refreshing instructions defers bank pagination and overview until a bank tab opens', async t => {
  const viewer = await mount({ bankCount: 250, defaultBank: 'bank-0' })
  await viewer.click('Instructions')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const start = viewer.requests.length
  await viewer.click('Refresh')
  assert.deepEqual(viewer.requests.slice(start).map(url => url.pathname.split('/').at(-1)), ['instructions'])
  await act(() => t.mock.timers.runAll())
  assert.equal(viewer.button('Refresh').disabled, false)

  await viewer.click('Memories')
  const requests = viewer.requests.slice(start)
  assert.deepEqual(requests.filter(url => url.pathname.endsWith('/banks')).map(url => Number(url.searchParams.get('offset'))), [0, 100, 200])
  assert.equal(requests.filter(url => url.pathname.endsWith('/overview')).length, 1)
})

test('closing a loading detail releases the refresh indicator', async t => {
  const viewer = await mount()
  await viewer.click('Documents')
  await viewer.row()
  const fetch = window.fetch
  let detailSignal
  window.fetch = (url, options) => {
    if (!url.pathname.endsWith('/document')) return fetch(url, options)
    const { signal } = options
    detailSignal = signal
    return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await viewer.click('Refresh')
  await act(() => t.mock.timers.runAll())
  assert.equal(detailSignal.aborted, false)
  assert.equal(viewer.button('Refresh').disabled, true)

  await viewer.click('Close')
  assert.equal(detailSignal.aborted, true)
  await act(() => t.mock.timers.runAll())
  assert.equal(viewer.button('Refresh').disabled, false)
})

test('selecting a page only creates the newly selected row in the unpaged tree', async () => {
  const pageRoots = Array.from({ length: 10 }, (_, i) => ({ ...PAGE, id: `p${i}`, kind: 'page', children: [] }))
  let created = 0
  const viewer = await mount({ pageRoots, createElement(type, props, ...children) {
    if (props?.node && pageRoots.includes(props.node)) created++
    return h(type, props, ...children)
  } })
  await viewer.click('Pages')
  assert.equal(created, pageRoots.length)
  const rows = [...viewer.active().querySelectorAll('.hv-row')]
  for (const index of [0, 9]) {
    created = 0
    await act(async () => rows[index].click())
    assert.equal(viewer.last('page').searchParams.get('id'), `p${index}`)
    assert.deepEqual(rows.map(row => row.hasAttribute('aria-current')), rows.map((_, i) => i === index))
    assert.ok(created <= 1, `created ${created} rows on selection`)
  }
})

test('filtering memories reuses the rows of a hidden page tree', async () => {
  let idReads = 0
  const node = { ...PAGE, kind: 'page', children: [], get id() { idReads++; return PAGE.id } }
  const viewer = await mount({ pageRoots: [node] })
  await viewer.click('Pages')
  await viewer.row()
  assert.equal(viewer.active().querySelector('.hv-row').getAttribute('aria-current'), 'true')
  assert.ok(idReads > 0)

  await viewer.click('Memories')
  const before = idReads
  await viewer.click('World')
  assert.equal(idReads, before)
})

test('the instructions tab lists the chain in groups and renders the chosen file', async () => {
  const viewer = await mount()
  await viewer.click('Instructions')
  const pane = viewer.active()
  assert.match(pane.textContent, /User-global/)
  assert.match(pane.textContent, /Project~\/Projects\/app/)
  assert.deepEqual([...pane.querySelectorAll('.hv-row .hv-rowTitle')].map(x => x.textContent), ['~/.dsh/AGENTS.md', 'AGENTS.md', 'CLAUDE.md'])
  assert.match(pane.textContent, /duplicate/)
  assert.equal(pane.querySelector('[aria-label="Bank"]'), null, 'bank selector belongs to the bank tabs')
  assert.match(pane.querySelector('.hv-stats').textContent, /^3 files *loaded 2\.0 KB *project app$/)
  const row = [...pane.querySelectorAll('.hv-row')].find(x => x.querySelector('.hv-rowTitle').textContent === '~/.dsh/AGENTS.md')
  await act(async () => row.click())
  const detail = () => viewer.active().querySelector('.hv-detail')
  assert.match(detail().querySelector('.hv-markdown').textContent, /# Global rules/)
  await viewer.click('Source')
  assert.equal(detail().querySelector('.hv-markdown'), null)
  assert.match(detail().querySelector('pre').textContent, /# Global rules/)
  await viewer.click('~/Projects/other')
  assert.equal(viewer.last('instructions').searchParams.get('cwd'), '/home/u/Projects/other')
  assert.ok(viewer.active().querySelector('.hv-detail'), 'a user-global file stays open across directories')
})

test('instruction views keep both panel links valid but render only the selected body', async () => {
  const viewer = await mount()
  await viewer.click('Instructions')
  await viewer.row()
  const before = viewer.requests.length
  const detail = viewer.active().querySelector('.hv-detail')
  for (const [label, expected] of [['View', 'Rendered'], ['View', 'Source'], ['视图', '源码']]) {
    if (label === '视图') await viewer.setLocale('zh')
    else await viewer.click(expected)
    const tabs = detail.querySelectorAll(`[role="tablist"][aria-label="${label}"] [role="tab"]`)
    assert.equal(tabs.length, 2)
    for (const tab of tabs) {
      const panel = document.getElementById(tab.getAttribute('aria-controls'))
      assert.equal(panel?.getAttribute('role'), 'tabpanel')
      assert.equal(panel.getAttribute('aria-labelledby'), tab.id)
      const selected = tab.textContent === expected
      assert.equal(tab.getAttribute('aria-selected'), String(selected))
      assert.equal(panel.hidden, !selected)
      assert.equal(panel.textContent, selected ? INSTRUCTIONS.files[0].content : '')
    }
  }
  assert.equal(viewer.requests.length, before)
})

test('the instructions tab works while Hindsight is unreachable', async () => {
  await mount({ banksDown: true })
  assert.match(document.querySelector('[role="alert"]').textContent, /cannot reach Hindsight/)
  const tab = [...document.querySelectorAll('[role="tab"]')].find(x => x.textContent === 'Instructions')
  await act(async () => tab.click())
  const pane = document.querySelector('.hv-pane[data-active="true"]')
  assert.ok(pane)
  assert.equal(pane.querySelectorAll('.hv-row').length, 3)
  assert.equal(pane.querySelector('[role="alert"]'), null, 'Hindsight errors stay on the bank tabs')
})

for (const label of ['Next', 'Documents']) {
  test(`typing after ${label} leaves current rows untouched until results arrive`, async () => {
    let rows = 0
    let lists = 0
    const viewer = await mount({ createElement(type, props, ...children) {
      if (props?.item && props?.onOpen) rows++
      if (props?.className === 'hv-rows' || props?.className === 'hv-pager') lists++
      return h(type, props, ...children)
    } })
    rows = lists = 0
    await viewer.click(label)
    assert.ok(rows > 0 && lists > 0)
    const input = viewer.active().querySelector('input[type="search"]')
    rows = lists = 0
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(input, 'a')
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
    assert.equal(input.value, 'a')
    assert.equal(rows, 0)
    assert.equal(lists, 0)
    await viewer.row()
    assert.equal(viewer.active().querySelector('.hv-row').getAttribute('aria-current'), 'true')
  })
}

test('routine browsing and search typing skip hidden tabs, header, and open details', async t => {
  let segmentedTabsRenders = 0
  let markdownRenders = 0
  let menuRenders = 0
  const instrumented = new Proxy(primitives, {
    get: (target, key) => {
      if (key === 'SegmentedTabs') return (props) => { segmentedTabsRenders++; return target.SegmentedTabs(props) }
      if (key === 'MarkdownText') return (props) => { markdownRenders++; return target.MarkdownText(props) }
      if (key === 'Menu') return (props) => { menuRenders++; return target.Menu(props) }
      return target[key]
    },
  })
  const pageNode = { ...PAGE, kind: 'page', children: [] }
  const viewer = await mount({ resolvePrimitives: () => instrumented, pageRoots: [pageNode] })
  await viewer.row()
  await viewer.click('Documents')
  await viewer.row()
  await viewer.click('Pages')
  await viewer.row()
  await viewer.click('Memories')

  // Routine browsing on Memories must not re-render PageHeader or hidden PagesTab MarkdownText.
  const tabsBefore = segmentedTabsRenders
  const mdBefore = markdownRenders
  await viewer.click('World')
  await viewer.click('All types')
  await viewer.click('Next')
  assert.equal(segmentedTabsRenders, tabsBefore, 'routine list fetches do not re-render PageHeader')
  assert.equal(markdownRenders, mdBefore, 'hidden PagesTab MarkdownText does not re-render during Memories browsing')

  // Typing in search box must actually update the search query without re-rendering Dropdown, PageHeader, or hidden MarkdownText.
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const menuBefore = menuRenders
  const searchInput = viewer.active().querySelector('input[type="search"]')
  for (const text of ['a', 'ab', 'abc']) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(searchInput, text)
      searchInput.dispatchEvent(new window.Event('input', { bubbles: true }))
    })
  }
  assert.equal(searchInput.value, 'abc', 'search input received typed text')
  assert.equal(menuRenders, menuBefore, 'search typing does not re-render Dropdown')
  assert.equal(segmentedTabsRenders, tabsBefore, 'search typing does not re-render PageHeader')
  assert.equal(markdownRenders, mdBefore, 'search typing does not re-render hidden MarkdownText')
  // Advance past the 300ms search debounce and confirm the backend actually received q=abc.
  await act(async () => { t.mock.timers.tick(300) })
  assert.equal(viewer.last('memories')?.searchParams.get('q'), 'abc', 'debounced search actually queries q=abc')
  assert.equal(segmentedTabsRenders, tabsBefore, 'search fetch does not re-render PageHeader')
  assert.equal(markdownRenders, mdBefore, 'search fetch does not re-render hidden MarkdownText')
})

test('locale switch updates hidden kept-alive tabs and memoized labels on return', async () => {
  const viewer = await mount({ locale: 'en' })
  await viewer.click('Documents')
  await viewer.setLocale('zh')
  // Header tabs update immediately while on Documents.
  assert.ok(viewer.button('记忆'), 'header tab switched to Chinese')
  await viewer.click('记忆')
  // State filter menu items inside the previously hidden MemoriesTab also updated to Chinese.
  assert.ok(viewer.button('有效'), 'state filter label in returning MemoriesTab updated to Chinese')
  assert.equal(viewer.button('Valid'), undefined, 'stale English state filter label is gone')
})
