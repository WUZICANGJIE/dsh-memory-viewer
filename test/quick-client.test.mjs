import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import React, { act, createElement as h } from 'react'
import { createPortal } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { JSDOM } from 'jsdom'

const source = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const name = '@vectorize-io/hindsight-coding-agents'
const moduleName = `${name}/dsh`
const ok = value => ({ ok: true, value })
const badge = () => document.querySelector('#chip > [title]')
const toggle = () => document.querySelector('[role="switch"]')
const cleanups = []
globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

async function mount({ locale = 'en', manager = {}, canWrite = true, policy, portals = true } = {}) {
  const dom = new JSDOM('<body><main></main></body>', { url: 'http://localhost:3080', runScripts: 'outside-only' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  const requests = []
  const items = ['A', 'B', 'C'].map(workspaceId => ({ workspaceId, title: 'same', sessionIds: [`draft-${workspaceId}`] }))
  window.fetch = async (url, options) => {
    if (url.pathname !== '/api/memory-viewer/workspace-policy') {
      const data = url.pathname.endsWith('/banks') ? { banks: [{ bank_id: 'A' }] } : { items: [], total: 0 }
      return { ok: true, json: async () => data }
    }
    requests.push([url.pathname, options.method, options.credentials])
    return policy ?? { ok: true, json: async () => ({ workspaces: [
      { workspaceId: 'A', enabled: true }, { workspaceId: 'B', enabled: false }, { workspaceId: 'C', enabled: null },
    ] }) }
  }
  const writes = [], visits = [], disposers = [], slots = new Map()
  const bundle = { name, installed: true, availability: 'profile', enabled: true, rows: [{ moduleName, entryId: 'hindsight' }] }
  const plugin = { moduleName, entryId: 'hindsight', enabled: true, fiberPhase: 'active' }
  let changed, reconnect, dictionaries, extension, setInventoryAccess, whenAccessDisposed = 0, generation = { id: 1 }
  let activeLocale = locale
  let writable = canWrite
  const pluginManager = {
    listBundles: async () => ok([bundle]),
    listPlugins: async () => ok(bundle.enabled ? [plugin] : []),
    async setBundleEnabled(target, enabled) {
      writes.push([target, enabled])
      bundle.enabled = enabled
      bundle.rows[0].entryId = enabled ? 'hindsight' : undefined
      changed()
      return ok({ application: 'applied', enabled })
    },
    ...manager,
  }
  const primitives = new Proxy({
    SegmentedTabs: ({ className, items, onChange }) => h('div', { className, role: 'tablist' },
      items.map(item => h('button', { key: item.value, role: 'tab', onClick: () => onChange(item.value) }, item.label))),
    Input: ({ type }) => h('input', { type }),
    Switch: ({ checked, onChange, label, disabled, title }) => h('button', {
      type: 'button', role: 'switch', 'aria-checked': checked, 'aria-label': label, disabled, title, onClick: () => onChange(!checked),
    }),
  }, { get: (target, key) => target[key] ?? (() => h('svg')) })
  window.__ModuleLoader__ = { load: def => { extension = def.factory(id => ({
    react: React, 'react-dom': portals ? { createPortal } : undefined, '@deepseek-ai/dsh-client-ui-primitives': primitives,
  })[id]) } }
  window.eval(source)
  const ctx = {
    effect: fn => disposers.push(fn()),
    locale: { register: (_, dict) => { dictionaries = dict; return () => {} }, bind: () => key => dictionaries[activeLocale][key] },
    slots: {
      inject: (_, fn) => fn(),
      register: ({ name, id }, component) => { slots.set(name, { id, component }); return () => slots.delete(name) },
    },
    inject: (services, fn) => { if (services.includes('remote.pluginManager')) fn(ctx) },
    connection: { generation: { getSnapshot: () => generation, subscribe: fn => { reconnect = fn; return () => { reconnect = null } } } },
    remoteAccess: { whenAccess: (action, fn) => {
      assert.equal(action, 'pluginManager/listBundles')
      let dispose = fn()
      setInventoryAccess = allowed => {
        dispose?.()
        dispose = allowed ? fn() : null
      }
      return () => { whenAccessDisposed++; dispose?.(); dispose = null }
    } },
    remote: { pluginManager, $on: (event, fn) => {
      assert.equal(event, 'plugin-manager/changed')
      changed = fn
      return () => { changed = null }
    } },
  }
  const root = createRoot(document.querySelector('main'))
  cleanups.push(async () => {
    await act(() => root.unmount())
    for (const dispose of disposers.reverse()) dispose?.()
    dom.window.close()
  })
  const useRemoteAccess = action => {
    assert.equal(action, 'pluginManager/setBundleEnabled')
    return writable
  }
  const render = async ({ open = true, accessHook = true, draft, chipShape = true, workspaceHook = true, locale: nextLocale, canWrite: nextCanWrite } = {}) => act(async () => {
    if (nextLocale !== undefined) activeLocale = nextLocale
    if (nextCanWrite !== undefined) writable = nextCanWrite
    const panel = open && h(slots.get('main').component, { useRemoteAccess: accessHook ? useRemoteAccess : undefined })
    const options = slots.get('conversation.hero.options')?.component
    const chip = id => h('button', { id, type: 'button', 'aria-haspopup': 'menu', 'aria-expanded': false,
      onClick: () => visits.push(id) }, h('svg'), h('span', null, 'same'), chipShape && h('svg'))
    const hero = draft && h('div', { key: draft + chipShape }, chip('chip'),
      h('div', { 'data-slot': 'conversation.hero.workspace' }, chip('dropdown')),
      h('div', { 'data-slot': 'conversation.hero.agentPreset' }),
      h('div', null, h('div', { 'data-slot': 'conversation.hero.options' }, options && h(options, {
        sessionId: `draft-${draft}`, useWorkspaces: workspaceHook ? select => select({ items, phase: 'ready' }) : undefined,
      }))))
    root.render(h(React.Fragment, null, hero, panel, h('nav', null, chip('sidebar'), h('div', { id: 'entry' },
      h('button', { type: 'button', onClick: () => visits.push('viewer') }, h(slots.get('sidebar.panellist').component)),
      h('button', { type: 'button', onClick: () => visits.push('unpin') })))))
  })
  await act(async () => { extension.apply(ctx) })
  await render()
  return { slots, requests, writes, visits, bundle, plugin, pluginManager, items, render, setInventoryAccess,
    get whenAccessDisposed() { return whenAccessDisposed },
    get changedSubscribed() { return changed !== null },
    get reconnectSubscribed() { return reconnect !== null },
    dispose: () => { for (const dispose of disposers.splice(0).reverse()) dispose?.() },
    changed: () => changed(),
    reconnect: next => { generation = next; reconnect() } }
}

test('the panel tab row owns the native switch, not the sidebar or tablist', async () => {
  const { slots, writes, visits, render } = await mount()
  assert.ok(!slots.has('sidebar.panellist.trailing'))
  assert.ok(!document.querySelector('nav [role="switch"]'))
  const tabs = document.querySelector('.hv-root [role="tablist"]')
  const control = tabs.nextElementSibling
  assert.ok(control?.contains(toggle()))
  assert.equal(control.textContent, 'Hindsight')
  assert.ok(control.compareDocumentPosition(document.querySelector('input[type="search"]')) & window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.equal(toggle().getAttribute('aria-label'), 'Hindsight global switch')
  assert.match(toggle().title, /on globally/)
  assert.equal(toggle()?.getAttribute('aria-checked'), 'true')
  assert.equal(toggle().parentElement.closest('button') === null, true)
  assert.deepEqual(writes, [])
  await act(async () => toggle().click())
  assert.equal(toggle()?.getAttribute('aria-checked'), 'false')
  assert.match(toggle().title, /off globally/)
  await render({ open: false })
  assert.ok(!toggle())
  await render()
  assert.equal(toggle()?.getAttribute('aria-checked'), 'false')
  await act(async () => toggle().click())
  assert.equal(toggle()?.getAttribute('aria-checked'), 'true')
  assert.deepEqual(writes, [[name, false], [name, true]])
  assert.deepEqual(visits, [])
  for (const button of document.querySelectorAll('#entry > button:not([role])')) button.click()
  assert.deepEqual(visits, ['viewer', 'unpin'])
})

test('only the active pane hosts the switch across all four kept-alive tabs', async () => {
  const { writes } = await mount({ locale: 'zh' })
  for (const label of ['文档', '页面', '指令', '记忆']) {
    const tabs = document.querySelectorAll('.hv-pane[data-active="true"] [role="tab"]')
    await act(async () => [...tabs].find(tab => tab.textContent === label).click())
    assert.equal(document.querySelectorAll('[role="switch"]').length, 1)
    assert.equal(toggle().closest('[role="tabpanel"]').getAttribute('aria-label'), label)
    assert.equal(toggle().getAttribute('aria-label'), 'Hindsight 总开关')
    assert.equal(toggle().title, 'Hindsight 已全局开启')
  }
  assert.deepEqual(writes, [])
})

test('a main slot without the access hook cannot expose a write control', async () => {
  const { render, writes } = await mount()
  await render({ accessHook: false, draft: 'A' })
  assert.ok(!toggle())
  assert.ok(document.querySelector('.hv-root [role="tablist"]'))
  assert.equal(badge()?.dataset.enabled, 'true')
  assert.deepEqual(writes, [])
})

test('losing and regaining inventory access updates an open panel without remounting it', async () => {
  const { setInventoryAccess, writes } = await mount()
  const tabs = document.querySelector('[role="tablist"]')
  assert.ok(toggle())
  await act(async () => setInventoryAccess(false))
  assert.ok(!toggle())
  await act(async () => setInventoryAccess(true))
  assert.ok(tabs.isConnected)
  assert.equal(toggle()?.getAttribute('aria-checked'), 'true')
  assert.deepEqual(writes, [])
})

test('hero badge follows the session workspace ID, not the title, without decorating sidebars or menus', async () => {
  const { render, requests, visits } = await mount({ locale: 'zh' })
  await render({ draft: 'A' })
  assert.match(badge()?.title ?? '', /已开启/)
  assert.equal(badge().previousElementSibling.textContent, 'same')
  assert.equal(badge().nextElementSibling.tagName, 'svg')
  assert.equal(document.querySelectorAll('#dropdown [title], #sidebar [title]').length, 0)
  assert.deepEqual(requests, [['/api/memory-viewer/workspace-policy', 'GET', 'same-origin']])
  badge().click()
  assert.deepEqual(visits, ['chip'])
  await render({ draft: 'B' })
  assert.match(badge().title, /工作区.*禁用/)
  assert.equal(badge().dataset.enabled, 'false')
  await render({ draft: 'C' })
  assert.match(badge().title, /未知/)
  await act(async () => toggle().click())
  assert.match(badge().title, /全局关闭/)
  assert.equal(badge().dataset.enabled, 'false')
  await render({ draft: 'not-found' })
  assert.ok(!badge())
  await render({ draft: 'A', chipShape: false })
  assert.ok(!badge())
  await render()
  assert.ok(!badge())
})
test('hero refreshes policy when the same workspace changes its main directory', async () => {
  let enabled = true
  const policy = { ok: true, json: async () => ({ workspaces: [{ workspaceId: 'A', enabled }] }) }
  const { render, items, requests } = await mount({ policy })
  items[0] = { ...items[0], path: '/allowed' }
  await render({ draft: 'A' })
  assert.equal(badge()?.dataset.enabled, 'true')
  items[0] = { ...items[0], title: 'renamed' }
  await render({ draft: 'A' })
  assert.equal(requests.length, 1)
  enabled = false
  items[0] = { ...items[0], path: '/excluded' }
  await render({ draft: 'A' })
  assert.equal(badge()?.dataset.enabled, 'false')
  assert.equal(requests.length, 2)
})

test('restart-required survives the manager event and distinguishes persisted from live state', async () => {
  const { render, pluginManager, bundle, changed } = await mount()
  await render({ draft: 'A' })
  pluginManager.setBundleEnabled = async () => {
    bundle.enabled = false
    pluginManager.listPlugins = async () => ok([{ moduleName, enabled: true, fiberPhase: 'active' }])
    return ok({ application: 'restart-required' })
  }
  await act(async () => toggle().click())
  await act(async () => changed())
  assert.match(toggle().title, /restart/i)
  assert.ok(toggle().disabled)
  assert.match(badge().title, /restart/i)
  assert.equal(badge().dataset.enabled, 'unknown')
})

test('a refused write, thrown error or mismatched readback never claims success', async () => {
  const { pluginManager } = await mount()
  for (const failure of [
    async () => ({ ok: false, error: { code: 'denied', message: 'sensitive' } }),
    async () => { throw new Error('sensitive') },
    async () => ok({ application: 'failed' }),
    async () => ok({ application: 'applied' }),
  ]) {
    pluginManager.setBundleEnabled = failure
    await act(async () => toggle().click())
    assert.equal(toggle().getAttribute('aria-checked'), 'true')
    assert.match(toggle().title, /failed|denied/i)
    assert.doesNotMatch(toggle().title, /sensitive/)
  }
})

test('read-only switch cannot write; denied policy never shows as enabled', async () => {
  const { render, writes } = await mount({ canWrite: false, policy: { ok: false, status: 403, json: async () => ({}) } })
  await render({ draft: 'A' })
  assert.ok(toggle().disabled)
  assert.match(toggle().title, /permission|read.only/i)
  toggle().click()
  assert.deepEqual(writes, [])
  assert.match(badge().title, /unknown/i)
})
test('optional portal support or workspace hooks may be absent without breaking the viewer', async () => {
  const { slots } = await mount({ portals: false })
  assert.ok(slots.has('main'))
  assert.ok(!toggle())
})

test('no workspace hook means no badge, not a broken options slot', async () => {
  const { render } = await mount()
  await render({ draft: 'A', workspaceHook: false })
  assert.ok(!badge())
  assert.ok(toggle())
})

test('a different plugin, missing package or refused inventory hides both controls', async () => {
  const { pluginManager, bundle, changed, render, writes } = await mount()
  await render({ draft: 'A' })
  for (const inventory of [ok([{ ...bundle, name: 'other' }]), ok([{ ...bundle, availability: 'missing' }]), { ok: false }]) {
    pluginManager.listBundles = async () => inventory
    await act(async () => changed())
    assert.ok(!badge())
    assert.ok(!toggle())
  }
  assert.deepEqual(writes, [])
})

test('a disconnected write cannot override another Host generation or be sent twice', async () => {
  const { pluginManager, reconnect } = await mount()
  const held = Promise.withResolvers()
  let calls = 0
  pluginManager.setBundleEnabled = () => { calls++; return held.promise }
  await act(async () => { toggle().click(); toggle().click() })
  assert.ok(toggle().disabled)
  assert.equal(calls, 1)
  await act(async () => reconnect(null))
  assert.ok(!toggle())
  await act(async () => reconnect({ id: 2 }))
  await act(async () => held.resolve(ok({ application: 'restart-required' })))
  assert.equal(toggle().getAttribute('aria-checked'), 'true')
  assert.ok(!toggle().disabled)
})
test('a missing writer is read-only; an enabled manifest alone is not an active fiber', async () => {
  const { plugin, changed, render } = await mount({ manager: { setBundleEnabled: undefined } })
  await render({ draft: 'A' })
  assert.ok(toggle().disabled)
  assert.equal(badge().dataset.enabled, 'true')
  plugin.fiberPhase = 'failed'
  await act(async () => changed())
  assert.equal(badge().dataset.enabled, 'unknown')
  assert.match(badge().title, /unknown/i)
})

test('a failed readback does not silently drop the switch after an explicit write', async () => {
  const { pluginManager, render } = await mount()
  await render({ draft: 'A' })
  pluginManager.listPlugins = async () => { throw new Error('disconnected') }
  await act(async () => toggle().click())
  assert.ok(toggle()?.disabled)
  assert.match(toggle().title, /failed|unknown/i)
  assert.match(badge().title, /unknown/i)
})

test('hero skips workspace-policy requests while Hindsight is off and fetches once enabled', async () => {
  const { bundle, plugin, pluginManager, render, requests } = await mount({
    manager: {
      listBundles: async () => ok([{ name, installed: true, availability: 'profile', enabled: false, rows: [{ moduleName, entryId: undefined }] }]),
      listPlugins: async () => ok([]),
    },
  })
  bundle.enabled = false
  await render({ draft: 'A' })
  assert.equal(badge()?.dataset.enabled, 'false')
  assert.match(badge()?.title ?? '', /off globally/i)
  await render({ draft: 'B' })
  assert.equal(requests.length, 0, 'no workspace-policy requests while Hindsight is off')
  pluginManager.listBundles = async () => ok([bundle])
  pluginManager.listPlugins = async () => ok([plugin])
  await act(async () => toggle().click())
  assert.equal(requests.length, 1, 'enabling Hindsight triggers one workspace-policy request')
  assert.equal(badge()?.dataset.enabled, 'false')
  assert.match(badge()?.title ?? '', /disabled for this workspace/i)
})

test('quick switch reflects locale and write-access changes on rerender and disposes all listeners via ctx.effect', async () => {
  const host = await mount({ locale: 'en', canWrite: true })
  assert.equal(toggle().getAttribute('aria-label'), 'Hindsight global switch')
  assert.equal(toggle().title, 'Hindsight is on globally')
  assert.equal(toggle().disabled, false)

  await host.render({ locale: 'zh' })
  assert.equal(toggle().getAttribute('aria-label'), 'Hindsight 总开关')
  assert.equal(toggle().title, 'Hindsight 已全局开启')

  await host.render({ canWrite: false })
  assert.equal(toggle().disabled, true)
  assert.match(toggle().title, /只读/)
  await act(async () => toggle().click())
  assert.deepEqual(host.writes, [])

  assert.equal(host.changedSubscribed, true)
  assert.equal(host.reconnectSubscribed, true)
  await act(async () => { host.dispose() })
  assert.equal(host.whenAccessDisposed, 1)
  assert.equal(host.changedSubscribed, false)
  assert.equal(host.reconnectSubscribed, false)
  assert.equal(host.slots.has('conversation.hero.options'), false)
})
