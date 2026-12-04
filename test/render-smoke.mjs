/**
 * Render smoke test for the browser half.
 *
 * The Web panel cannot be opened from a shell, so this harness runs `client.js`
 * against a tiny React stand-in: hooks keep state across passes, effects run
 * after each pass, and a stub `fetch` serves canned Hindsight payloads. It
 * asserts the panel renders, the memory detail path renders, and both other tabs
 * render their lists — the failures that would otherwise only show up as a blank
 * slot entry in the browser console.
 *
 * Run: node test/render-smoke.mjs
 */
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

// ----------------------------------------------------------------- fixtures ---

import { MEMORY, MEMORY_2, DOCUMENT, PAGE } from './support/fixtures.mjs'

function respond(path, params) {
  if (path === '/api/memory-viewer/banks') {
    return { banks: [{ bank_id: 'default', name: 'default', fact_count: 2 }], total: 1, limit: 100, offset: 0 }
  }
  if (path === '/api/memory-viewer/overview') {
    return {
      bank: 'default',
      apiUrl: 'http://hindsight.test:18888',
      stats: {
        total_nodes: 2,
        total_documents: 1,
        total_observations: 1,
        last_memory_write_at: '2026-10-25T10:00:00+00:00',
        pending_operations: 0,
      },
      bankInfo: { bankId: 'default', factCount: 2 },
    }
  }
  if (path === '/api/memory-viewer/memories') {
    return { items: [MEMORY, MEMORY_2], total: 2, limit: 25, offset: 0 }
  }
  if (path === '/api/memory-viewer/memory') {
    return params.get('id') === 'mem-2' ? MEMORY_2 : MEMORY
  }
  if (path === '/api/memory-viewer/documents') {
    return { items: [{ ...DOCUMENT, originalText: undefined }], total: 1, limit: 25, offset: 0 }
  }
  if (path === '/api/memory-viewer/document') return DOCUMENT
  if (path === '/api/memory-viewer/pages') {
    return {
      roots: [
        {
          id: 'folder-1',
          kind: 'folder',
          name: 'Architecture',
          description: null,
          tags: [],
          timestamp: null,
          isStale: false,
          lastRefreshFailedAt: null,
          trigger: null,
          children: [
            {
              id: 'page-1',
              kind: 'page',
              name: 'Key decisions',
              description: 'What we decided and why.',
              tags: [],
              timestamp: '2026-10-25T10:00:00+00:00',
              isStale: true,
              lastRefreshFailedAt: null,
              trigger: null,
              children: [],
            },
          ],
        },
      ],
    }
  }
  if (path === '/api/memory-viewer/page') return PAGE
  return { error: `unexpected route ${path}` }
}

// ------------------------------------------------------------------- react ---

let dirty = false
let pendingEffects = []
const hookStore = new Map()
let activeHooks = null

const isSameDeps = (a, b) => {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
  return a.every((value, index) => Object.is(value, b[index]))
}

function useHooks(path) {
  let slots = hookStore.get(path)
  if (slots === undefined) {
    slots = []
    hookStore.set(path, slots)
  }
  activeHooks = { slots, index: 0 }
  return activeHooks
}

const hook = {
  useState(initial) {
    const ctx = activeHooks
    const index = ctx.index++
    if (ctx.slots[index] === undefined) ctx.slots[index] = { value: typeof initial === 'function' ? initial() : initial }
    const slot = ctx.slots[index]
    const set = (next) => {
      const value = typeof next === 'function' ? next(slot.value) : next
      if (Object.is(value, slot.value) === false) {
        slot.value = value
        dirty = true
      }
    }
    return [slot.value, set]
  },
  useEffect(fn, deps) {
    const ctx = activeHooks
    const index = ctx.index++
    const previous = ctx.slots[index]
    if (previous !== undefined && isSameDeps(previous.deps, deps)) return
    ctx.slots[index] = { deps }
    pendingEffects.push(fn)
  },
  useRef(initial) {
    const ctx = activeHooks
    const index = ctx.index++
    if (ctx.slots[index] === undefined) ctx.slots[index] = { current: initial }
    return ctx.slots[index]
  },
  useCallback(fn) {
    activeHooks.index += 1
    return fn
  },
  useMemo(fn) {
    activeHooks.index += 1
    return fn()
  },
}

const React = {
  createElement(type, props, ...children) {
    const resolved = children.length === 0 ? props?.children : children.length === 1 ? children[0] : children
    const nextProps = { ...(props ?? {}) }
    if (resolved !== undefined) nextProps.children = resolved
    return { type, props: nextProps, key: props?.key ?? null }
  },
}
React.useState = hook.useState
React.useEffect = hook.useEffect
React.useRef = hook.useRef
let nextId = 0
React.useId = () => hook.useRef(`smoke-${nextId++}`).current
React.useCallback = hook.useCallback
React.useMemo = hook.useMemo
// A one-shot render only needs the current snapshot.
React.useSyncExternalStore = (_subscribe, getSnapshot) => getSnapshot()
// The stand-in re-renders everything every pass, so memo is the identity.
React.memo = (component) => component

/** Render one element tree into plain `{tag, props, children}` nodes. */
function renderElement(element, path) {
  if (element === null || element === undefined || element === false || element === true) return null
  if (typeof element === 'string' || typeof element === 'number') return String(element)
  if (Array.isArray(element)) {
    return element.map((child, index) => renderElement(child, `${path}[${child?.key ?? index}]`))
  }
  if (typeof element.type === 'function') {
    const previous = activeHooks
    useHooks(path)
    let output
    try {
      output = element.type(element.props ?? {})
    } catch (error) {
      error.message = `while rendering ${element.type.name || 'anonymous'} at ${path}: ${error.message}`
      throw error
    } finally {
      activeHooks = previous
    }
    return renderElement(output, `${path}>`)
  }
  const children = element.props?.children
  const list = Array.isArray(children) ? children : children === undefined || children === null ? [] : [children]
  return {
    tag: element.type,
    props: element.props ?? {},
    children: list.map((child, index) => renderElement(child, `${path}/${index}`)),
  }
}

/** Every string in a rendered tree, in document order. */
function textOf(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (typeof node === 'string') {
    out.push(node)
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) textOf(child, out)
    return out
  }
  textOf(node.children, out)
  return out
}

/** Every rendered node matching a predicate, depth-first. */
function find(node, predicate, out = []) {
  if (node === null || node === undefined || typeof node === 'string' || Array.isArray(node) === false && typeof node !== 'object') {
    if (Array.isArray(node)) for (const child of node) find(child, predicate, out)
    return out
  }
  if (Array.isArray(node)) {
    for (const child of node) find(child, predicate, out)
    return out
  }
  if (predicate(node)) out.push(node)
  find(node.children, predicate, out)
  return out
}

/** The visible tab panel: hidden (kept-alive) panels must not satisfy a lookup. */
function activePane(node) {
  return find(node, (entry) => entry.props.role === 'tabpanel' && entry.props['data-active'] === true)[0]
}

const flush = async () => {
  for (let index = 0; index < 6; index += 1) await Promise.resolve()
}

/** Render to quiescence: run effects, await async work, repeat while state changed. */
async function settle(rootPath, rootElement) {
  let tree = renderElement(rootElement, rootPath)
  for (let pass = 0; pass < 40; pass += 1) {
    while (pendingEffects.length > 0) {
      const queue = pendingEffects
      pendingEffects = []
      for (const effect of queue) effect()
      await flush()
    }
    await flush()
    if (dirty === false) return tree
    dirty = false
    tree = renderElement(rootElement, rootPath)
  }
  throw new Error('render did not settle within 40 passes')
}

// -------------------------------------------------------------------- boot ---

// ------------------------------------------------------------- primitives ---

/**
 * Stand-ins for the host's shared primitives: each renders the plain element
 * the real one wraps, so the tree stays inspectable. MarkdownText records the
 * source it was handed instead of rendering it.
 */
const primitives = new Proxy(
  {
    Button: ({ variant, size, icon, children, ...rest }) => React.createElement('button', { type: 'button', ...rest, 'data-variant': variant }, icon, children),
    Input: ({ icon, ...rest }) => React.createElement('span', null, icon, React.createElement('input', rest)),
    Tag: ({ tone, children }) => React.createElement('span', { 'data-tone': tone ?? 'outline' }, children),
    Pill: ({ active, onClick, children, ...rest }) =>
      React.createElement(onClick === undefined ? 'span' : 'button', { ...rest, onClick, 'data-active': active === true }, children),
    Tooltip: ({ children }) => children,
    SegmentedTabs: ({ items, value, onChange, label }) =>
      React.createElement(
        'div',
        { role: 'tablist', 'aria-label': label },
        items.map((item) =>
          React.createElement('button', { key: item.value, role: 'tab', 'aria-selected': item.value === value, onClick: () => onChange(item.value) }, item.label),
        ),
      ),
    MarkdownText: ({ text }) => React.createElement('div', { 'data-markdown': text }),
    StateDot: ({ state }) => React.createElement('span', { 'data-state': state }),
    // Items render inline (not only while open) so a test can see and pick them.
    Menu: ({ anchor, items, selectedId, onSelect }) =>
      React.createElement(
        'span',
        null,
        anchor,
        (items ?? []).map((item) =>
          React.createElement('button', { key: item.id, role: 'menuitem', 'aria-checked': item.id === selectedId, onClick: () => onSelect(item.id) }, item.label),
        ),
      ),
  },
  {
    // Every Icon* export is a 16px svg.
    get: (target, key) =>
      key in target ? target[key] : typeof key === 'string' && key.startsWith('Icon') ? ({ size }) => React.createElement('svg', { width: size, 'data-icon': key }) : undefined,
  },
)

let plugin = null
/** Every Host path the panel requested, in order. */
const requests = []
/** Every requested URL, for asserting query parameters. */
const queries = []
const localStorage = new Map()
const documentStub = {
  head: { appendChild() {} },
  createElement: () => ({ dataset: {}, remove() {}, textContent: '' }),
  querySelector: () => null,
}

const sandbox = {
  window: {
    __ModuleLoader__: {
      load(definition) {
        plugin = definition.factory((name) => {
          if (name === 'react') return React
          if (name === '@deepseek-ai/dsh-client-ui-primitives') return primitives
          throw new Error(`unexpected module request: ${name}`)
        })
        if (definition.id !== 'dsh-memory-viewer') throw new Error(`unexpected module id: ${definition.id}`)
      },
    },
    location: { origin: 'http://localhost:3080' },
    localStorage: {
      getItem: (key) => (localStorage.has(key) ? localStorage.get(key) : null),
      setItem: (key, value) => localStorage.set(key, String(value)),
    },
  },
  document: documentStub,
  setTimeout: () => 0,
  clearTimeout: () => {},
  console,
  fetch: async (input) => {
    const url = new URL(String(input))
    requests.push(url.pathname)
    queries.push(url)
    const body = respond(url.pathname, url.searchParams)
    return { ok: body.error === undefined, status: body.error === undefined ? 200 : 500, json: async () => body }
  },
  URL,
  Promise,
  Object,
  Array,
  Number,
  String,
  JSON,
  Math,
  Date,
  Error,
  Map,
  Set,
  isNaN,
  AbortController,
  parseFloat,
  parseInt,
  encodeURIComponent,
  decodeURIComponent,
}

sandbox.globalThis = sandbox
sandbox.self = sandbox.window
vm.createContext(sandbox)
vm.runInContext(SOURCE, sandbox, { filename: 'client.js' })

if (plugin === null) throw new Error('client.js did not register a module')

// Mount the plugin exactly as the Harness would, capturing slot registrations.
const registrations = []
const dictionaries = {}
const ctx = {
  effect(fn) {
    const cleanup = fn()
    return typeof cleanup === 'function' ? cleanup : () => {}
  },
  locale: {
    register(namespace, dicts) {
      dictionaries[namespace] = dicts
      return () => {}
    },
    bind(namespace) {
      return (key, params) => {
        const dict = dictionaries[namespace]?.en ?? {}
        const template = dict[key] ?? key
        if (params === undefined) return template
        return template.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match))
      }
    },
  },
  slots: {
    inject(_name, callback) {
      callback()
      return () => {}
    },
    register(registration, component) {
      registrations.push({ registration, component })
      return () => {}
    },
  },
}

plugin.apply(ctx)

const failures = []
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`ok   ${label}`)
  } else {
    failures.push(label)
    console.log(`FAIL ${label}${detail === undefined ? '' : ` — ${detail}`}`)
  }
}

check('plugin advertises slots + locale', JSON.stringify(plugin.inject) === JSON.stringify(['slots', 'locale']), JSON.stringify(plugin.inject))
const panel = registrations.find((entry) => entry.registration.name === 'main' && entry.registration.key === 'memory-viewer')
const icon = registrations.find((entry) => entry.registration.name === 'sidebar.panellist' && entry.registration.id === 'memory-viewer')
check('registers the sidebar entry', icon !== undefined)
check('registers the main panel page', panel !== undefined)
check('ships en + zh dictionaries', dictionaries['dsh-memory-viewer']?.en !== undefined && dictionaries['dsh-memory-viewer']?.zh !== undefined)

const t = ctx.locale.bind('dsh-memory-viewer')
const Page = () => panel.component({ t })

// --- memories tab
let tree = await settle('page', Page())
let text = textOf(tree).join('\u0001')
const compact = textOf(tree).join('')
check('header renders the panel title', textOf(tree).includes('Memory'))
check('header renders the bank selector value', text.includes('default (2)'))
check('header renders the counters', compact.includes('2 memories') && compact.includes('1 documents') && compact.includes('1 observations'))
check('memory rows render their text', text.includes('bearer token never reaches the browser'))
check('memory rows render type badges', text.includes('world') && text.includes('observation'))

const memoryRows = find(tree, (node) => typeof node.props.className === 'string' && node.props.className.startsWith('hv-row') && typeof node.props.onClick === 'function')
check('memory rows are clickable', memoryRows.length === 2, `found ${memoryRows.length}`)
memoryRows[0].props.onClick()
tree = await settle('page', Page())
text = textOf(tree).join('\u0001')
check('memory detail renders full text', text.includes('proxies Hindsight on the Host'))
check('memory detail renders entities and tags', text.includes('Hindsight') && text.includes('source:chat'))
check('memory detail links the source document', text.includes('Open document') && text.includes('doc-1'))

// --- documents tab
const tabButton = (label) =>
  find(activePane(tree), (node) => node.tag === 'button' && node.props.role === 'tab' && textOf(node).join('') === label)[0]
const documentsTab = tabButton('Documents')
check('documents tab button exists', documentsTab !== undefined)
documentsTab.props.onClick()
tree = await settle('page', Page())
text = textOf(activePane(tree)).join('\u0001')
check('document rows render', text.includes('doc-1'))

const documentRow = find(activePane(tree), (node) => typeof node.props.className === 'string' && node.props.className.startsWith('hv-row') && typeof node.props.onClick === 'function')[0]
check('document row is clickable', documentRow !== undefined)
documentRow.props.onClick()
tree = await settle('page', Page())
text = textOf(tree).join('\u0001')
check('document detail renders the source text', text.includes('assistant: hi there'))
check('document detail renders its metadata', text.includes('platform') && text.includes('a2a'))
check('document detail offers its memories', text.includes('Memories from this document'))

// --- pages tab
const pagesTab = tabButton('Pages')
check('pages tab button exists', pagesTab !== undefined)
pagesTab.props.onClick()
tree = await settle('page', Page())
text = textOf(activePane(tree)).join('\u0001')
check('page tree renders the folder', text.includes('Architecture'))
check('page tree renders the page row', text.includes('Key decisions'))
check('page tree marks staleness', text.includes('stale'))

const pageRow = find(activePane(tree), (node) => typeof node.props.className === 'string' && node.props.className.startsWith('hv-row') && typeof node.props.onClick === 'function')[0]
check('page row is clickable', pageRow !== undefined)
pageRow.props.onClick()
tree = await settle('page', Page())
text = textOf(tree).join('\u0001')
const markdown = find(activePane(tree), (node) => typeof node.props['data-markdown'] === 'string')
check('page body goes to the host markdown renderer', markdown.length === 1 && markdown[0].props['data-markdown'] === PAGE.body)
check('page detail renders its title', text.includes('Key decisions'))

// --- keep-alive: returning to a visited tab keeps its state and does not refetch
const before = requests.filter((path) => path.endsWith('/memories')).length
tabButton('Memories').props.onClick()
tree = await settle('page', Page())
text = textOf(activePane(tree)).join('\u0001')
check('memories tab keeps its open detail across tab switches', text.includes('proxies Hindsight on the Host') && text.includes('Open document'))
check('returning to a visited tab does not refetch its list', requests.filter((path) => path.endsWith('/memories')).length === before)
const panes = find(tree, (node) => node.props.role === 'tabpanel')
check('visited tabs stay mounted but only one is active', panes.length === 3 && panes.filter((node) => node.props['data-active'] === true).length === 1)

// --- hand-off: a document asks for its memories
tabButton('Documents').props.onClick()
tree = await settle('page', Page())
const viewMemories = find(activePane(tree), (node) => node.tag === 'button' && textOf(node).join('').includes('Memories from this document'))[0]
check('document detail exposes the hand-off button', viewMemories !== undefined)
viewMemories.props.onClick()
tree = await settle('page', Page())
text = textOf(activePane(tree)).join('\u0001')
const chip = find(activePane(tree), (node) => node.props['data-active'] === true && typeof node.props.className === 'string' && node.props.className.includes('hv-docFilter'))
check('hand-off switches to memories with a document filter chip', chip.length === 1 && textOf(chip[0]).join('').includes('doc-1'))
check('hand-off clears the memory selection', find(activePane(tree), (node) => node.tag === 'aside').length === 0)


// --- dropdown: the state filter is a host Menu whose choice reaches the request
const invalidated = find(activePane(tree), (node) => node.props.role === 'menuitem' && textOf(node).join('') === 'Invalidated')[0]
check('state filter offers its choices as menu items', invalidated !== undefined)
invalidated.props.onClick()
tree = await settle('page', Page())
const lastMemories = queries.filter((url) => url.pathname.endsWith('/memories')).at(-1)
check('choosing a state refetches with that state', lastMemories?.searchParams.get('state') === 'invalidated')

// --- refresh: the host ongoing dot replaces the glyph while a manual refresh runs
const refreshButton = () => find(activePane(tree), (node) => node.tag === 'button' && node.props['aria-label'] === 'Refresh')[0]
check('refresh is enabled once the first load settled', refreshButton()?.props.disabled === false)
refreshButton().props.onClick()
tree = renderElement(Page(), 'page')
for (const effect of pendingEffects.splice(0)) effect()
tree = renderElement(Page(), 'page')
check('a manual refresh shows the ongoing dot and disables the button', refreshButton()?.props.disabled === true && find(refreshButton(), (node) => node.props['data-state'] === 'ongoing').length === 1)
tree = await settle('page', Page())

// --- sidebar icon
const iconTree = renderElement({ type: icon.component, props: { size: 18, active: true }, key: null }, 'icon')
const svg = find(iconTree, (node) => node.tag === 'svg')
check('sidebar icon is the host database glyph', svg.length === 1 && svg[0].props['data-icon'] === 'IconDatabaseOutlineRegular' && svg[0].props.width === 18)

if (failures.length > 0) {
  console.error(`\n${failures.length} check(s) failed: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nall render smoke checks passed')
