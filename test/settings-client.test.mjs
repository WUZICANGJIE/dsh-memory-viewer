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

const SOURCE = await readFile(new URL('../client.js', import.meta.url), 'utf8')
const h = React.createElement
const cleanups = []
globalThis.IS_REACT_ACT_ENVIRONMENT = true
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

const primitives = new Proxy({
  Button: ({ variant, size, icon, children, ...props }) => h('button', { ...props, 'data-size': size, 'data-variant': variant }, icon, children),
  Input: ({ icon, ...props }) => h('span', null, icon, h('input', props)),
  Tag: ({ children }) => h('span', { 'data-tag': true }, children),
  Pill: ({ active, children, ...props }) => h('button', props, children),
  Tooltip: ({ children }) => children,
  SegmentedTabs: () => null,
  Menu: ({ anchor }) => anchor,
  StateDot: ({ state }) => h('span', { 'data-state': state }),
  MarkdownText: ({ text }) => h('div', null, text),
  // Asynchronous like the Host's: state can change while it is open.
  Modal: ({ open, title, footer }) => open ? h('div', { 'data-modal': true, role: 'dialog', 'aria-label': title }, footer) : null,
}, { get: (target, key) => key in target ? target[key] : String(key).startsWith('Icon') ? () => h('svg') : undefined })

/**
 * One Host entry form with the revision fence of `ctx.configForms`. A class,
 * like the Host's: methods need `this`. As on the Host, the value is the user
 * layer over the composition layer, so `unset` restores the composed value.
 */
class FakeForm {
  constructor(user, { writable = true, base = {} } = {}) {
    this.snapshot = { status: 'ready', value: { ...base, ...user }, base, user, revision: 1, writable }
    this.listeners = new Set()
    this.mutations = []
  }
  getSnapshot() { return this.snapshot }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  external(user) {
    const base = this.snapshot.base
    this.snapshot = { ...this.snapshot, value: { ...base, ...user }, user, revision: this.snapshot.revision + 1 }
    for (const listener of this.listeners) listener()
  }
  async mutate(ops, revision) {
    this.mutations.push({ ops, revision })
    if (revision !== this.snapshot.revision) return false
    const next = { ...this.snapshot.user }
    for (const op of ops) op.op === 'unset' ? delete next[op.path[0]] : next[op.path[0]] = op.value
    this.external(next)
    return true
  }
}

class FakeGeneration {
  constructor() { this.current = { id: 1 }; this.listeners = new Set() }
  getSnapshot() { return this.current }
  subscribe(listener) { this.listeners.add(listener); return () => this.listeners.delete(listener) }
  /** A reconnect: a new generation object, as the Host publishes one. */
  reconnect() {
    this.current = { id: this.current.id + 1 }
    for (const listener of [...this.listeners]) listener()
  }
}

async function mountSettings({ navigation, locale = 'en', value = {}, base, holdCredentials = false, holdChecks = false, hostLags = false, strictMode = false, writable, check = { ok: true, apiUrl: 'http://row.test', bankId: 'default', banks: ['default', 'work'], total: 2, bankFound: true }, setResult = { ok: true } } = {}) {
  const dom = new JSDOM('<!doctype html><html><head></head><body><main></main></body></html>', { url: 'http://localhost:3080', runScripts: 'outside-only' })
  globalThis.window = dom.window
  globalThis.document = dom.window.document
  dom.window.requestAnimationFrame = (callback) => setTimeout(callback, 0)
  const form = new FakeForm(value, { writable, base })
  const requests = []
  const credentialWrites = []
  /** Held credential writes, released in order by the test. */
  const held = []
  const generation = new FakeGeneration()
  /** Held connection probes, released by the test. */
  const heldChecks = []
  const signals = []
  let tokenStored = true
  const initial = { ...(base ?? {}), ...value }
  dom.window.fetch = async (input, init) => {
    const url = new URL(input)
    requests.push(url)
    if (init?.signal) signals.push({ route: url.pathname.split('/').at(-1), signal: init.signal })
    const route = url.pathname.split('/').at(-1)
    if (route === 'banks') return { ok: false, status: 502, json: async () => ({ error: 'cannot reach Hindsight' }) }
    // A lagging Host keeps serving what it had before any save.
    const values = hostLags ? initial : form.getSnapshot().value
    if (route === 'settings') return { ok: true, status: 200, json: async () => ({
      namespace: 'memory-viewer', credentials: true, token: { configured: tokenStored, writable: true, source: tokenStored ? 'file' : null },
      values: { apiUrl: values.apiUrl ?? '', apiTokenEnv: values.apiTokenEnv ?? '', bankId: values.bankId ?? '' },
      effective: { apiUrl: values.apiUrl || 'http://file.test', bankId: values.bankId || 'default', tokenRef: values.apiTokenEnv || 'HINDSIGHT_API_TOKEN', sources: { apiUrl: 'file', bankId: 'file', apiToken: tokenStored ? 'credential' : 'none', apiTokenDetail: tokenStored ? 'file' : null } },
      fallback: { apiUrl: { value: 'http://file.test', source: 'file' }, bankId: { value: 'default', source: 'default' } },
      legacyToken: false, configFile: { path: '~/.hindsight/coding-agent.json', found: true },
    }) }
    if (route === 'check') {
      if (holdChecks) await new Promise((resolve) => heldChecks.push(resolve))
      const served = form.getSnapshot().value
      return { ok: true, status: 200, json: async () => ({ ...check, apiUrl: served.apiUrl || 'http://file.test', bankId: served.bankId || 'default' }) }
    }
    throw new Error(`Unexpected ${url}`)
  }
  let plugin
  dom.window.__ModuleLoader__ = { load: (definition) => { plugin = definition.factory((name) => name === 'react' ? React : primitives) } }
  dom.window.eval(SOURCE)
  let dictionaries
  const registrations = []
  const disposers = []
  const ctx = {
    get: (name) => name === 'pluginNavigation' ? navigation : undefined,
    effect: (fn) => { const dispose = fn(); if (typeof dispose === 'function') disposers.push(dispose) },
    locale: { register: (_ns, value) => { dictionaries = value; return () => {} }, bind: () => (key, params) => (dictionaries[locale][key] ?? key).replace(/\{(\w+)\}/g, (match, name) => params?.[name] ?? match) },
    slots: { inject: (_name, callback) => callback(), register: (registration, component) => { registrations.push({ registration, component }); return () => {} } },
  }
  ctx.inject = (services, callback) => {
    assert.equal(JSON.stringify(services), JSON.stringify(['slots', 'configForms', 'connection', 'remote', 'remote.credentials']))
    callback({
      ...ctx,
      configForms: { get: (namespace) => { assert.equal(namespace, 'memory-viewer'); return form } },
      connection: { generation },
      remote: { credentials: {
        set: async (ref, token) => {
          if (holdCredentials) await new Promise((resolve) => held.push(resolve))
          credentialWrites.push(['set', ref, token])
          return setResult
        },
        unset: async (ref) => {
          if (holdCredentials) await new Promise((resolve) => held.push(resolve))
          credentialWrites.push(['unset', ref])
          tokenStored = false
          return { ok: true }
        },
      } },
    })
  }
  plugin.apply(ctx)
  const find = (name, key) => registrations.find((entry) => entry.registration.name === name && (entry.registration.key ?? entry.registration.id) === key)
  const root = createRoot(document.querySelector('main'))
  cleanups.push(async () => { await act(() => root.unmount()); for (const dispose of disposers.reverse()) dispose(); dom.window.close() })
  const page = find('plugins.bundle.config', 'dsh-memory-viewer')
  assert.ok(page, 'the plugin bundle owns the settings form')
  const wrap = (node) => strictMode ? h(React.StrictMode, null, node) : node
  await act(async () => { root.render(wrap(h(page.component))) })
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })
  const field = (name) => document.querySelector(`[data-field="${name}"]`)
  const button = (text) => [...document.querySelectorAll('button')].find((element) => element.textContent === text || element.getAttribute('aria-label') === text)
  const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
  return {
    dom, form, requests, signals, credentialWrites, registrations, find, field, button, held, heldChecks, settle,
    async viewer() { await act(async () => { root.render(h(find('main', 'memory-viewer').component)) }); await settle() },
    async releaseCheck() { await act(async () => { heldChecks.shift()() }); await settle() },
    async close() { await act(async () => { root.render(null) }) },
    /** Stress concurrent writes with multiple mounts of the same bundle editor. */
    async openAll() {
      const surfaces = [page, page, page]
      await act(async () => { root.render(h(React.Fragment, null, surfaces.map((entry, i) => h('div', { key: i, 'data-surface': i }, h(entry.component))))) })
      await settle()
    },
    in(index) {
      const scope = () => document.querySelector(`[data-surface="${index}"]`)
      return {
        field: (name) => scope().querySelector(`[data-field="${name}"]`),
        text: () => scope().textContent,
        type: async (name, text) => {
          const element = scope().querySelector(`[data-field="${name}"]`)
          await act(async () => {
            Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(element, text)
            element.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
          })
        },
        save: async () => { await act(async () => { scope().querySelector('button[type=submit]').click() }); await settle() },
      }
    },
    async reconnect() { await act(async () => { generation.reconnect() }); await settle() },
    async open() { await act(async () => { root.render(h(page.component)) }); await settle() },
    async release() { await act(async () => { held.shift()() }); await settle() },
    async confirmModal() {
      const confirm = [...document.querySelectorAll('[data-modal] button')].at(-1)
      assert.ok(confirm, 'modal confirm button')
      await act(async () => { confirm.click() })
      await settle()
    },
    text: () => document.body.textContent,
    async type(name, text) {
      const element = field(name)
      assert.ok(element, `field ${name}`)
      await act(async () => {
        Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, 'value').set.call(element, text)
        element.dispatchEvent(new dom.window.Event('input', { bubbles: true }))
      })
    },
    async click(text) {
      const element = button(text)
      assert.ok(element, `button ${text}`)
      await act(async () => { element.click() })
      await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)) })
    },
  }
}

test('the toolbar and bank error both open the plugin bundle through host navigation', async () => {
  const opened = []
  const page = await mountSettings({ navigation: { openBundle: name => opened.push(name) } })
  await page.viewer()
  await page.click('Settings')
  await page.click('Open settings')
  assert.deepEqual(opened, ['dsh-memory-viewer', 'dsh-memory-viewer'])
  assert.ok(page.button('Retry'))
})

for (const [locale, action, path] of [
  ['en', 'Settings', 'Plugins → Memory Viewer → Settings'],
  ['zh', '打开设置', '插件 → 记忆查看器 → 设置'],
]) {
  test(`without plugin navigation ${action} shows the ${locale} path in the viewer`, async () => {
    const page = await mountSettings({ locale })
    await page.viewer()
    await page.click(action)
    assert.ok(page.text().includes(path))
    assert.ok(!page.field('token'))
  })
}

test('if a navigation attempt fails, bank recovery still gives directions and can be retried', async () => {
  const navigation = { openBundle() { throw new Error('navigation unavailable') } }
  const page = await mountSettings({ navigation })
  await page.viewer()
  await page.click('Open settings')
  assert.match(page.text(), /Plugins → Memory Viewer → Settings/)
  const opened = []
  navigation.openBundle = name => opened.push(name)
  await page.click('Open settings')
  assert.deepEqual(opened, ['dsh-memory-viewer'])
  assert.doesNotMatch(page.text(), /Plugins → Memory Viewer → Settings/)
})

test('only the plugin bundle supplies settings, alongside the unchanged viewer entry and panel', async () => {
  const page = await mountSettings()
  assert.deepEqual(page.registrations.map(({ registration: { name, id, key } }) => [name, id ?? key]), [
    ['sidebar.panellist', 'memory-viewer'],
    ['main', 'memory-viewer'],
    ['plugins.bundle.config', 'dsh-memory-viewer'],
  ])
  assert.equal(page.field('apiUrl').placeholder, 'http://file.test')
  assert.match(page.text(), /Leave blank to use http:\/\/file\.test from coding-agent\.json\./)
  assert.match(page.text(), /then ~\/\.hindsight\/coding-agent\.json, the file the memory engine reads/)
  assert.match(page.text(), /Saved in DSH/)
})

for (const [locale, address, bank, remove] of [
  ['en', 'Hindsight server address', 'Default bank', 'Remove saved token'],
  ['zh', 'Hindsight 服务器地址', '默认记忆库', '移除保存的令牌'],
]) {
  test(`compact ${locale} settings keep token controls visible and put source details in the disclosure`, async () => {
    const page = await mountSettings({ locale })
    const body = document.querySelector('.hv-settings-body')
    const details = body.querySelector('details')
    assert.equal(page.field('apiUrl').labels[0].textContent, address)
    assert.equal(page.field('bankId').labels[0].textContent, bank)
    assert.ok(!body.querySelector('h3'))
    assert.equal(window.getComputedStyle(body).gap, '24px')
    assert.equal(details.open, false)
    assert.ok(details.contains(page.field('apiTokenEnv')))
    assert.ok(!details.contains(page.button(remove)))
    assert.equal(page.button(remove).type, 'button')
    assert.ok(!details.contains(body.querySelector('[role=status]')))
    const main = body.cloneNode(true)
    main.querySelector('details').remove()
    assert.doesNotMatch(main.textContent, /HINDSIGHT_|coding-agent\.json/)
    assert.match(details.textContent, /HINDSIGHT_API_TOKEN/)
    assert.match(details.textContent, /~\/\.hindsight\/coding-agent\.json/)
    assert.match(details.textContent, /http:\/\/file\.test/)
    for (const field of body.querySelectorAll('input[aria-describedby]')) {
      for (const id of field.getAttribute('aria-describedby').split(' ')) {
        const description = document.getElementById(id)
        assert.ok(description, id)
        assert.equal(details.contains(description), details.contains(field))
        assert.ok(!description.querySelector('button'))
      }
    }
  })
}

test('settings actions follow reading order with the primary submit last', async () => {
  const page = await mountSettings()
  await page.type('bankId', 'other')
  const actions = page.dom.window.document.querySelector('.hv-settings-actions')
  assert.deepEqual([...actions.querySelectorAll('button')].map(button => button.type), ['button', 'submit'])
  assert.equal(actions.lastElementChild.textContent, 'Save and test')
})

test('save writes changed fields under the read revision, stores the token, then tests the saved connection', async () => {
  const page = await mountSettings({ value: { bankId: 'old' } })
  await page.type('apiUrl', ' http://row.test/ ')
  await page.type('bankId', '')
  await page.type('token', 'new-secret')
  assert.match(page.text(), /Unsaved changes/)
  await page.click('Save and test')
  assert.equal(JSON.stringify(page.form.mutations), JSON.stringify([{ ops: [{ op: 'set', path: ['apiUrl'], value: 'http://row.test' }, { op: 'unset', path: ['bankId'] }], revision: 1 }]))
  assert.deepEqual(page.credentialWrites, [['set', 'HINDSIGHT_API_TOKEN', 'new-secret']])
  assert.equal(page.field('token').value, '', 'the token input is cleared, never echoed')
  assert.ok(page.requests.some((url) => url.pathname.endsWith('/check')))
  assert.ok(page.requests.every((url) => !url.href.includes('new-secret')), 'the token never travels in a viewer route')
  assert.match(page.text(), /Token saved/)
  assert.match(page.text(), /Connected · 2 banks/)
  assert.equal(document.querySelectorAll('.hv-settings-result[role="status"] [data-state="done"]').length, 2)
  assert.equal(page.dom.window.document.querySelector('datalist')?.children.length, 2, 'banks from the test feed the bank field')
})

test('an unchanged form only tests, and invalid input is refused before any write', async () => {
  const page = await mountSettings({ check: { ok: false, apiUrl: 'http://file.test', bankId: 'default', code: 'auth', error: 'nope' } })
  await page.click('Save and test')
  assert.equal(page.form.mutations.length, 0)
  assert.match(page.text(), /The server refused the token\./)
  assert.ok(document.querySelector('.hv-settings-result[role="alert"] [data-state="error"]'))

  await page.type('apiUrl', 'ftp://user:pw@x.test')
  await page.type('token', 'HINDSIGHT_API_TOKEN=abc')
  await page.click('Save and test')
  assert.equal(page.form.mutations.length, 0)
  assert.equal(page.credentialWrites.length, 0)
  assert.equal(page.field('apiUrl').getAttribute('aria-invalid'), 'true')
  assert.match(page.text(), /Enter one token without spaces/)
})

test('a write from elsewhere keeps the draft, shows the difference and writes nothing', async () => {
  const page = await mountSettings()
  await page.type('apiUrl', 'http://mine.test')
  await page.type('token', 'secret-value')
  await act(async () => { page.form.external({ apiUrl: 'http://theirs.test' }) })
  assert.match(page.text(), /Settings changed elsewhere/)
  assert.match(page.text(), /Saved elsewhere: http:\/\/theirs\.test/)
  assert.ok(page.button('Save and test').disabled)
  await page.click('Keep my edits')
  assert.equal(page.field('apiUrl').value, 'http://mine.test')
  await page.click('Save and test')
  assert.deepEqual(page.form.mutations.map((entry) => entry.revision), [2], 'the retry is fenced on the newer revision')
  assert.deepEqual(page.credentialWrites, [['set', 'HINDSIGHT_API_TOKEN', 'secret-value']])
})

test('a refused credential write keeps the token for another try', async () => {
  const page = await mountSettings({ setResult: { ok: false } })
  await page.type('token', 'kept-secret')
  await page.click('Save and test')
  assert.match(page.text(), /The token was not saved/)
  assert.equal(page.field('token').value, 'kept-secret')
})

test('cancelling token removal preserves the draft and collapsed validation still focuses the invalid field', async () => {
  const page = await mountSettings()
  await page.type('bankId', 'typed-bank')
  const remove = page.button('Remove saved token')
  assert.equal(remove.type, 'button')
  assert.equal(remove.dataset.size, 'sm')
  await page.click('Remove saved token')
  await page.click('Keep editing')
  assert.ok(!document.querySelector('[role="dialog"]'))
  const advanced = page.field('apiTokenEnv').closest('details')
  advanced.open = true
  await page.type('apiTokenEnv', 'bad name')
  advanced.open = false
  await page.click('Save and test')
  assert.ok(advanced.open)
  assert.equal(document.activeElement.dataset.field, 'apiTokenEnv')
  assert.equal(page.field('apiTokenEnv').value, 'bad name')
  assert.equal(page.field('apiTokenEnv').getAttribute('aria-invalid'), 'true')
  assert.equal(page.field('bankId').value, 'typed-bank')
  assert.equal(page.form.mutations.length, 0)
  assert.equal(page.credentialWrites.length, 0)
  assert.ok(!page.requests.some(url => url.pathname.endsWith('/check')))
})

test('the saved token can be removed after confirmation', async () => {
  const page = await mountSettings()
  await page.click('Remove saved token')
  assert.equal(page.credentialWrites.length, 0, 'nothing is removed before confirming')
  await page.confirmModal()
  assert.equal(JSON.stringify(page.credentialWrites), JSON.stringify([['unset', 'HINDSIGHT_API_TOKEN']]))
  assert.match(page.text(), /Saved token removed/)
  assert.ok(document.querySelector('.hv-settings-result[role="status"] [data-state="done"]'))
})

test('a removal confirmed after the credential name changed elsewhere removes nothing', async () => {
  const page = await mountSettings()
  await page.click('Remove saved token')
  await act(async () => { page.form.external({ apiTokenEnv: 'OTHER_TOKEN' }) })
  await page.settle()
  await page.confirmModal()
  assert.equal(page.credentialWrites.length, 0)
  assert.match(page.text(), /The credential name changed before the token was removed/)
})

test('clearing a field shadowed by a composed value writes the empty value instead of restoring it', async () => {
  const page = await mountSettings({ value: { apiUrl: 'http://row.test', apiTokenEnv: 'MINE' }, base: { apiUrl: 'http://composed.test', apiTokenEnv: 'COMPOSED' } })
  await page.type('apiUrl', '')
  await page.type('apiTokenEnv', 'HINDSIGHT_API_TOKEN')
  await page.click('Save and test')
  assert.equal(JSON.stringify(page.form.mutations[0].ops), JSON.stringify([
    { op: 'set', path: ['apiUrl'], value: '' },
    { op: 'set', path: ['apiTokenEnv'], value: 'HINDSIGHT_API_TOKEN' },
  ]))
  assert.doesNotMatch(page.text(), /Settings changed elsewhere/, 'no false conflict')
  assert.equal(page.field('apiUrl').value, '')
})

test('unsaved edits arm the unload warning while the page is open', async () => {
  const page = await mountSettings()
  const unload = () => {
    const event = new page.dom.window.Event('beforeunload', { cancelable: true })
    page.dom.window.dispatchEvent(event)
    return event.defaultPrevented
  }
  assert.equal(unload(), false)
  await page.type('token', 'typed-secret')
  assert.equal(unload(), true)
  await page.type('token', '')
  assert.equal(unload(), false)
})

test('a page reopened during a save waits for it, so the older token cannot land last', async () => {
  const page = await mountSettings({ holdCredentials: true })
  await page.type('token', 'token-A')
  await page.click('Save and test')
  await page.close()
  await page.open()
  assert.match(page.text(), /Saving…/, 'the reopened page waits for the earlier write')
  assert.equal(page.field('token'), null)
  await page.release()
  assert.equal(page.field('token').value, '', 'the finished save left no draft behind')
  await page.type('token', 'token-B')
  await page.click('Save and test')
  await page.release()
  assert.equal(JSON.stringify(page.credentialWrites.map((write) => write[2])), JSON.stringify(['token-A', 'token-B']))
})

test('a save refused after its page closed keeps the draft for the next visit', async () => {
  const page = await mountSettings()
  await page.type('apiUrl', 'http://mine.test')
  // The write stays open while the page closes; then another writer wins.
  let release
  const mutate = page.form.mutate.bind(page.form)
  page.form.mutate = async (ops, revision) => {
    await new Promise((resolve) => { release = resolve })
    page.form.external({ bankId: 'theirs' })
    return mutate(ops, revision)
  }
  await page.click('Save and test')
  await page.close()
  await act(async () => { release() })
  await page.settle()
  await page.open()
  assert.equal(page.field('apiUrl').value, 'http://mine.test')
  assert.match(page.text(), /Unsaved draft restored/)
  assert.match(page.text(), /Settings changed elsewhere/)
})

test('a removal still running when the page is reopened finishes before a new token is saved', async () => {
  const page = await mountSettings({ holdCredentials: true })
  await page.click('Remove saved token')
  await page.confirmModal()
  await page.close()
  await page.open()
  assert.match(page.text(), /Saving…/, 'the reopened page waits for the removal')
  await page.release()
  await page.type('token', 'new-token')
  await page.click('Save and test')
  await page.release()
  assert.equal(JSON.stringify(page.credentialWrites.map((write) => write[0])), JSON.stringify(['unset', 'set']))
})

test('a credential write sent before a reconnect still finishes before the next one', async () => {
  const page = await mountSettings({ holdCredentials: true })
  await page.type('token', 'token-A')
  await page.click('Save and test')
  await page.reconnect()
  assert.match(page.text(), /Saving…/, 'the new connection waits for the write already sent')
  assert.equal(page.field('token'), null)
  await page.release()
  await page.type('token', 'token-B')
  await page.click('Save and test')
  await page.release()
  assert.equal(JSON.stringify(page.credentialWrites.map((write) => write[2])), JSON.stringify(['token-A', 'token-B']))
})

test('editors waiting on the same write resume one at a time, in the order saved', async () => {
  const page = await mountSettings({ holdCredentials: true })
  await page.openAll()
  const [a, b, c] = [page.in(0), page.in(1), page.in(2)]
  await a.type('token', 'token-A')
  await a.save()
  await b.type('token', 'token-B')
  await b.save()
  await c.type('token', 'token-C')
  await c.save()
  assert.equal(page.held.length, 1, 'only the first write is in flight')
  await page.release()
  assert.equal(page.held.length, 1, 'B runs alone; C still waits')
  await page.release()
  await page.release()
  assert.equal(JSON.stringify(page.credentialWrites.map((write) => write[2])), JSON.stringify(['token-A', 'token-B', 'token-C']))
})

test('a token of spaces is dropped instead of lingering as an unsaved draft', async () => {
  const page = await mountSettings()
  await page.type('token', '   ')
  await page.click('Save and test')
  assert.equal(page.credentialWrites.length, 0)
  assert.equal(page.field('token').value, '')
  assert.doesNotMatch(page.text(), /Unsaved changes/)
  const event = new page.dom.window.Event('beforeunload', { cancelable: true })
  page.dom.window.dispatchEvent(event)
  assert.equal(event.defaultPrevented, false)
})

test('a save the Host has not applied yet is not reported as tested', async t => {
  const page = await mountSettings({ hostLags: true })
  await page.type('apiUrl', 'http://new.test')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  await act(async () => { page.button('Save and test').click() })
  for (let i = 0; i < 14; i++) await act(async () => { t.mock.timers.tick(200) })
  assert.match(page.text(), /DSH has not applied the new settings yet/)
  assert.ok(!page.requests.some((url) => url.pathname.endsWith('/check')), 'the old connection is not probed')
  assert.doesNotMatch(page.text(), /Connected/)
})

test('a test overtaken by another editor\'s write is discarded, not reported', async () => {
  const page = await mountSettings({ holdChecks: true })
  await page.openAll()
  const [a, b] = [page.in(0), page.in(1)]
  await a.type('apiUrl', 'http://a.test')
  await a.save()
  assert.equal(page.heldChecks.length, 1, 'A is testing')
  await b.type('token', 'token-B')
  await b.save()
  await page.releaseCheck()
  assert.doesNotMatch(a.text(), /Connected/)
  assert.match(a.text(), /Settings changed again during the test/)
  await page.releaseCheck()
  assert.match(b.text(), /Connected/, 'B tested its own save')
})

test('a page reopened behind a pending removal shows the token state after it', async () => {
  const page = await mountSettings({ holdCredentials: true })
  await page.click('Remove saved token')
  await page.confirmModal()
  await page.close()
  await page.open()
  await page.release()
  assert.match(page.text(), /No token/)
  assert.equal(page.button('Remove saved token'), undefined)
})

test('save reuses settled settings info without a redundant /settings refetch', async () => {
  const page = await mountSettings({ value: { apiUrl: 'http://old.test' } })
  const start = page.requests.length
  await page.type('apiUrl', 'http://new.test')
  await page.click('Save and test')
  const routes = page.requests.slice(start).map((url) => url.pathname.split('/').at(-1))
  assert.deepEqual(routes, ['settings', 'check'])
  assert.match(page.text(), /Connected · 2 banks/)
})

test('closing settings aborts an in-flight connection check without losing writes', async () => {
  const page = await mountSettings({ holdChecks: true })
  await page.click('Save and test')
  const check = page.signals.findLast((entry) => entry.route === 'check')
  assert.ok(check, 'connection check passes an AbortSignal')
  assert.equal(check.signal.aborted, false)
  await page.close()
  assert.equal(check.signal.aborted, true)
  await page.releaseCheck()
})

test('settings page refreshes token status after StrictMode remounts', async () => {
  const page = await mountSettings({ strictMode: true })
  assert.match(page.text(), /Saved in DSH/)
  await page.click('Remove saved token')
  await page.confirmModal()
  assert.match(page.text(), /No token/)
  assert.doesNotMatch(page.text(), /Saved in DSH/)
})
