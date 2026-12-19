import test, { afterEach, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../index.js'
import { configFile, fetchHost } from './support/fetch-host.mjs'

const originalFetch = globalThis.fetch
beforeEach(t => configFile(t))
afterEach(() => { globalThis.fetch = originalFetch })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

function mount(config = {}, services = {}) {
  const host = fetchHost()
  apply({ ...host.ctx, get: name => services[name] }, {
    apiUrl: 'http://upstream.test', apiToken: 'test-secret', bankId: 'configured-bank', ...config,
  })
  return host
}

async function instructionFixture(t) {
  const base = await mkdtemp(join(tmpdir(), 'memory-viewer-'))
  const saved = Object.fromEntries(['HOME', 'USERPROFILE', 'DSH_HOME', 'DSH_AGENTS_HOME'].map(key => [key, process.env[key]]))
  t.after(async () => {
    for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value
    await rm(base, { recursive: true, force: true })
  })
  const home = join(base, 'home')
  const project = join(base, 'project')
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.DSH_HOME = join(home, '.dsh')
  process.env.DSH_AGENTS_HOME = join(home, '.agents')
  for (const dir of [process.env.DSH_HOME, process.env.DSH_AGENTS_HOME, join(project, '.git')]) await mkdir(dir, { recursive: true })
  const host = mount({}, { sessions: { list: () => [{ header: { cwd: project } }] } })
  return { base, home, project, host }
}

test('upstream warnings use only fixed labels, including failed checks with HTTP 200', async t => {
  const warn = t.mock.method(console, 'warn', () => { throw new Error('stderr unavailable') })
  const host = mount({ apiTokenEnv: 'PRIVATE_REF' })
  const detail = 'private text\nBearer test-secret'
  globalThis.fetch = async () => json({ detail, code: 'untrusted-code' }, 403)
  const check = await host.request('check')
  assert.equal(check.status, 200)
  assert.equal(check.body.code, 'auth')
  assert.equal(check.body.error, 'private text\nBearer [redacted]')

  globalThis.fetch = async () => json({ detail }, 503)
  assert.equal((await host.request('document?id=private-id&bank=private-bank')).status, 503)
  globalThis.fetch = async () => { throw Object.assign(new Error(detail), { code: 'private-code' }) }
  const offline = await host.request('memories?q=private-query&tags=private-tag')
  assert.equal(offline.status, 502)
  assert.equal(offline.body.code, 'unreachable')
  assert.equal((await mount({ apiToken: 'invalid\nsecret' }).request('banks')).body.code, 'token')
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=check stage=upstream code=auth'],
    ['[memory-viewer] purpose=document stage=upstream code=http'],
    ['[memory-viewer] purpose=memories stage=upstream code=unreachable'],
    ['[memory-viewer] purpose=banks stage=credentials code=token'],
  ])
})

test('settings read warnings omit thrown messages and keep the original error response', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const host = mount({ apiUrl: { get() { throw new Error('private URL\nprivate path') } } })
  for (const route of ['settings', 'overview']) {
    const response = await host.request(route)
    assert.equal(response.status, 502)
    assert.deepEqual(response.body, { error: 'private URL\nprivate path' })
  }
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=settings stage=settings code=read'],
    ['[memory-viewer] purpose=overview stage=settings code=read'],
  ])
})

test('settings warnings distinguish provider failures from an absent credential or config', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const credentials = { resolve: () => undefined, describe: () => ({ configured: false }) }
  const host = mount({ apiToken: '', apiTokenEnv: 'PRIVATE_REF' }, { credentials })
  assert.equal((await host.request('settings')).body.effective.sources.apiToken, 'none')
  globalThis.fetch = async () => json({ banks: [] })
  assert.equal((await host.request('check')).body.bankFound, false)
  assert.equal(warn.mock.callCount(), 0)

  const fail = () => { throw new Error('private provider data') }
  credentials.describe = fail
  assert.equal((await host.request('settings')).body.token.writable, false)
  credentials.resolve = fail
  assert.equal((await host.request('banks')).status, 200)
  globalThis.fetch = async () => json({ detail: 'private' }, 401)
  assert.equal((await host.request('check')).body.code, 'auth')
  const unavailable = mount({}, { get credentials() { return fail() } })
  assert.equal((await unavailable.request('settings')).body.credentials, false)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=settings stage=credentials code=describe'],
    ['[memory-viewer] purpose=banks stage=credentials code=resolve'],
    ['[memory-viewer] purpose=check stage=upstream code=auth'],
    ['[memory-viewer] purpose=settings stage=credentials code=lookup'],
  ])
})

test('config warnings are emitted once per failed read, not on cache hits', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  await writeFile(process.env.HINDSIGHT_CONFIG, '{"apiToken":"private-token"')
  const host = mount()
  for (let i = 0; i < 2; i++) assert.equal((await host.request('settings')).body.configFile.found, false)
  await writeFile(process.env.HINDSIGHT_CONFIG, '["private"]')
  assert.equal((await mount().request('settings')).body.configFile.found, false)
  process.env.HINDSIGHT_CONFIG = join(process.env.HINDSIGHT_CONFIG, '..')
  assert.equal((await mount().request('settings')).body.configFile.found, false)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=settings stage=config code=invalid'],
    ['[memory-viewer] purpose=settings stage=config code=invalid'],
    ['[memory-viewer] purpose=settings stage=config code=read'],
  ])
})

test('instruction warnings distinguish unavailable services from failed session and file reads', async t => {
  const { project, host } = await instructionFixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  assert.deepEqual((await mount().request('instructions')).body.files, [])
  assert.deepEqual((await host.request('instructions')).body.files, [])
  assert.equal(warn.mock.callCount(), 0)

  const fail = () => { throw new Error('private session and path') }
  const unavailable = mount({}, { sessions: { list: fail } })
  assert.deepEqual((await unavailable.request('instructions')).body.directories, [])
  const fallback = mount({}, {
    sessions: { list: () => [{ header: { cwd: project } }] },
    workingDirectory: { get: fail },
  })
  assert.equal((await fallback.request('instructions')).body.cwd, project)
  await writeFile(join(project, 'AGENTS.md'), 'private instructions')
  const spy = t.mock.method(fs.promises, 'open', fail)
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })
  assert.deepEqual((await host.request('instructions')).body.files, [])
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=instructions stage=instructions code=sessions'],
    ['[memory-viewer] purpose=instructions stage=instructions code=directory'],
    ['[memory-viewer] purpose=instructions stage=instructions code=read'],
  ])
})

test('a retired memory and unmodified responses are silent, unlike other upstream 404s', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const host = mount()
  globalThis.fetch = async () => json({ detail: 'missing' }, 404)
  assert.equal((await host.request('memory?id=retired')).status, 404)
  assert.equal((await host.request('banks')).status, 404)
  globalThis.fetch = async () => new Response(null, { status: 304 })
  assert.equal((await host.request('memory?id=unchanged')).status, 304)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=banks stage=upstream code=http'],
  ])
})

test('a missing memory id is refused before the upstream request', async t => {
  const upstream = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected upstream request'))
  assert.equal((await mount().request('memory')).status, 400)
  assert.equal(upstream.mock.callCount(), 0)
})

test('banks expose the configured default and attach credentials only upstream', async () => {
  let request
  globalThis.fetch = async (url, init) => { request = { url, init }; return json({ banks: [{ bank_id: 'A' }], total: 101 }) }
  const response = await mount().request('banks?limit=200&offset=-5')
  assert.equal(response.status, 200)
  assert.equal(response.body.defaultBank, 'configured-bank')
  assert.equal(new URL(request.url).searchParams.get('limit'), '100')
  assert.equal(new URL(request.url).searchParams.get('offset'), '0')
  assert.equal(request.init.headers.authorization, 'Bearer test-secret')
  assert.ok(!JSON.stringify(response).includes('test-secret'))
})

test('overview only requests stats; lists normalize fields and encode IDs', async () => {
  const calls = []
  globalThis.fetch = async url => {
    calls.push(url)
    if (url.includes('/stats')) return json({ total_nodes: 4 })
    return json({ items: [{ id: 'm', fact_type: 'world', entities: 'Alice, Bob' }], total: 1 })
  }
  const host = mount()
  const overview = await host.request('overview?bank=A%2FB')
  assert.equal(overview.status, 200)
  assert.equal(overview.body.stats.total_nodes, 4)
  assert.ok(!JSON.stringify(overview.body).includes('test-secret'))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].endsWith('/banks/A%2FB/stats?refresh=false'))
  const list = await host.request('memories?bank=A%2FB&tags=x&tags=y&document_id=doc%2F1')
  assert.equal(list.body.items[0].factType, 'world')
  assert.deepEqual(list.body.items[0].entities, ['Alice', 'Bob'])
  assert.equal(list.body.total, 1)
  assert.deepEqual(new URL(calls[1]).searchParams.getAll('tags'), ['x', 'y'])
})

test('literal and encoded dot segments in IDs or banks fail before reaching upstream', async () => {
  let calls = 0
  globalThis.fetch = async () => { calls++; return json({}) }
  const host = mount()
  const bankRoutes = ['overview', 'memories', 'memory?id=x', 'documents', 'document?id=x', 'chunks?id=x', 'pages', 'page?id=x']
  for (const value of ['.', '..', '%2e', '%2E', '%2e%2e', '.%2e', '%2E.']) {
    for (const route of ['memory', 'document', 'chunks', 'page']) {
      const path = `${route}?id=${value}`
      assert.equal((await host.request(path)).status, 400, path)
    }
    for (const route of bankRoutes) {
      const path = `${route}${route.includes('?') ? '&' : '?'}bank=${value}`
      assert.equal((await host.request(path)).status, 400, path)
    }
  }
  for (const bankId of ['.', '..']) {
    const configured = mount({ bankId })
    for (const route of bankRoutes) assert.equal((await configured.request(route)).status, 400, `configured ${bankId}: ${route}`)
  }
  assert.equal(calls, 0)
})

test('pages use the upstream Pages API and normalize the tree and detail', async () => {
  const calls = []
  globalThis.fetch = async url => {
    calls.push(new URL(url).pathname)
    return json(calls.length === 1
      ? { roots: [{ id: 'folder', kind: 'folder', children: [{ id: 'page/1', kind: 'page', name: 'Decisions', is_stale: true }] }] }
      : { id: 'page/1', name: 'Decisions', body: '# Decisions' })
  }
  const host = mount()
  const tree = await host.request('pages?bank=A%2FB')
  assert.equal(tree.status, 200)
  assert.equal(tree.body.roots[0].children[0].isStale, true)
  const page = await host.request('page?bank=A%2FB&id=page%2F1')
  assert.equal(page.status, 200)
  assert.equal(page.body.body, '# Decisions')
  assert.deepEqual(calls, ['/v1/default/banks/A%2FB/pages/tree', '/v1/default/banks/A%2FB/pages/page%2F1'])
})

test('owner reads preserve memory text, document metadata and chunk pages', async () => {
  const host = mount()
  globalThis.fetch = async () => json({ id: 'm', text: 'fixture memory' })
  assert.equal((await host.request('memory?id=m')).body.text, 'fixture memory')

  globalThis.fetch = async () => json({ items: [{ id: 'doc', document_metadata: { source: 'fixture' } }], total: 1 })
  const documents = await host.request('documents')
  assert.deepEqual(documents.body.items[0].metadata, { source: 'fixture' })

  const page = { items: [{ text: 'fixture chunk' }], total: 3 }
  globalThis.fetch = async url => {
    assert.equal(new URL(url).pathname, '/v1/default/banks/another-bank/documents/doc/chunks')
    assert.equal(new URL(url).search, '?limit=2&offset=1')
    return json(page)
  }
  const chunks = await host.request('chunks?bank=another-bank&id=doc&limit=2&offset=1')
  assert.equal(chunks.status, 200)
  assert.deepEqual(chunks.body, page)
})

test('malformed upstream responses produce one warning each, never empty banks', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const host = mount()
  for (const payload of ['<html>proxy error</html>', '', 'null', '[]', '{}']) {
    for (const route of ['banks', 'overview', 'memories', 'memory?id=x', 'documents', 'document?id=x', 'pages', 'page?id=x']) {
      globalThis.fetch = async () => new Response(payload)
      const result = await host.request(route)
      assert.equal(result.status, 502, `${route}: ${payload}`)
      assert.equal(typeof result.body.error, 'string')
      const code = payload.startsWith('<') ? 'invalid_json' : payload === '{}' ? 'invalid_shape' : 'invalid_object'
      assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
        [`[memory-viewer] purpose=${route.split('?')[0]} stage=response code=${code}`],
      ])
      warn.mock.resetCalls()
    }
  }
  globalThis.fetch = async () => json({ banks: 'private body' })
  assert.equal((await host.request('check')).body.ok, false)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=check stage=response code=invalid_shape'],
  ])
  globalThis.fetch = async () => json({ items: [null], total: 1 })
  assert.equal((await host.request('memories')).status, 502)
  globalThis.fetch = async () => json({ detail: 'missing item' }, 404)
  assert.deepEqual((await host.request('memory?id=x')).body, { error: 'missing item' })
  globalThis.fetch = async () => new Response(null, { status: 304 })
  const unmodified = await host.request('memory?id=x')
  assert.equal(unmodified.status, 304)
  assert.equal(unmodified.body, null)
})

test('aborting the Fetch request cancels upstream and clears its timeout', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const timers = t.mock.method(globalThis, 'setTimeout')
  const cleared = t.mock.method(globalThis, 'clearTimeout')
  let started
  const ready = new Promise(resolve => { started = resolve })
  let signal
  globalThis.fetch = (_url, init) => new Promise((_resolve, reject) => {
    signal = init.signal
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    started()
  })
  const controller = new AbortController()
  const pending = mount().request('memories', { signal: controller.signal })
  await ready
  controller.abort()
  const result = await pending
  assert.equal(result.status, 499)
  assert.equal(result.body, null)
  assert.equal(warn.mock.callCount(), 0)
  assert.equal(signal.aborted, true)
  assert.equal(getEventListeners(signal, 'abort').length, 0)
  const deadline = timers.mock.calls.find(call => call.arguments[1] === 20000)
  assert.ok(deadline)
  assert.ok(cleared.mock.calls.some(call => call.arguments[0] === deadline.result))
})

test('a disconnected instruction request aborts the current file and skips later files', async t => {
  const { project, host } = await instructionFixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  const first = join(project, 'AGENTS.md')
  await writeFile(first, '# Agents')
  await writeFile(join(project, 'CLAUDE.md'), '# Claude')

  const opened = []
  const reading = Promise.withResolvers()
  const openStream = fs.createReadStream
  const spy = t.mock.method(fs, 'createReadStream', (path, options) => {
    const stream = openStream(path, options)
    opened.push(path)
    reading.resolve(stream)
    return stream
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })

  const controller = new AbortController()
  const pending = host.request('instructions', { signal: controller.signal })
  const stream = await reading.promise
  controller.abort()
  const result = await pending
  assert.equal(stream.errored?.name, 'AbortError')
  assert.equal(stream.closed, true)
  assert.equal(warn.mock.callCount(), 0)
  assert.deepEqual(opened, [first])
  assert.equal(result.status, 499)
  assert.equal(result.body, null)
})

test('gzip round trips and respects explicit q=0', async () => {
  const originalText = '文档'.repeat(5000)
  globalThis.fetch = async () => json({ id: 'doc', original_text: originalText })
  const host = mount()
  for (const [accept, compressed] of [['gzip', true], ['gzip;q=0, identity', false], ['br, gzip;q=0.5', true]]) {
    const result = await host.request('document?id=doc', { headers: { 'accept-encoding': accept } })
    assert.equal(result.status, 200)
    assert.equal(result.headers['content-encoding'] === 'gzip', compressed)
    assert.equal(result.headers.vary, 'accept-encoding')
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.equal(result.headers['x-content-type-options'], 'nosniff')
    assert.equal(result.body.originalText, originalText)
    if (!compressed) assert.equal(Number(result.headers['content-length']), Buffer.byteLength(JSON.stringify(result.body)))
  }
})

test('hung upstream requests time out and return a readable gateway error', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let started
  const ready = new Promise(resolve => { started = resolve })
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    started()
  })
  const request = new Request('http://localhost/api/memory-viewer/memories')
  const pending = mount().dispatch(request)
  await ready
  t.mock.timers.tick(20000)
  const response = await pending
  assert.equal(response.status, 502)
  assert.match((await response.json()).error, /20000 ms/)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [['[memory-viewer] purpose=memories stage=upstream code=timeout']])
  assert.equal(getEventListeners(request.signal, 'abort').length, 0)
})

test('instructions follow the session chain, fold duplicates and only accept live session directories', async t => {
  const base = await mkdtemp(join(tmpdir(), 'memory-viewer-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const saved = Object.fromEntries(['HOME', 'USERPROFILE', 'DSH_HOME', 'DSH_AGENTS_HOME'].map(key => [key, process.env[key]]))
  t.after(() => { for (const [key, value] of Object.entries(saved)) value === undefined ? delete process.env[key] : process.env[key] = value })
  // Keep the temporary global roots outside the home used for display shortening.
  process.env.HOME = join(base, 'home')
  process.env.USERPROFILE = join(base, 'home')
  process.env.DSH_HOME = join(base, 'dsh')
  process.env.DSH_AGENTS_HOME = join(base, 'agents')
  const project = join(base, 'project')
  const nested = join(project, 'pkg', 'app')
  for (const dir of [process.env.DSH_HOME, process.env.DSH_AGENTS_HOME, join(project, '.git'), nested]) await mkdir(dir, { recursive: true })
  await writeFile(join(process.env.DSH_HOME, 'AGENTS.md'), '# Global\n')
  await writeFile(join(process.env.DSH_AGENTS_HOME, 'AGENTS.md'), '\n# Global\n\n')
  await writeFile(join(project, 'AGENTS.md'), '# Project\n')
  await writeFile(join(project, 'CLAUDE.md'), '# Project')
  await writeFile(join(nested, 'AGENTS.local.md'), '# Local\n')
  await writeFile(join(project, 'pkg', 'AGENTS.md'), 'x'.repeat(1024 * 1024 + 1))

  const sessions = [{ header: { cwd: project } }, { header: { cwd: '/elsewhere' } }, { header: { cwd: 'relative' } }, { header: {} }]
  const host = mount({}, {
    sessions: { list: () => sessions },
    workingDirectory: { get: session => session === sessions[1] ? nested : session.header.cwd },
  })
  const fallback = await host.request('instructions')
  assert.equal(fallback.status, 200)
  assert.equal(fallback.body.cwd, nested, 'the most recent live session is the default')
  assert.deepEqual(fallback.body.directories.map(entry => entry.cwd), [nested, project])
  assert.deepEqual(fallback.body.files.map(file => [file.scope, file.displayPath, file.duplicateOf, file.tooLarge]), [
    ['user', join(base, 'dsh', 'AGENTS.md'), null, false],
    ['user', join(base, 'agents', 'AGENTS.md'), join(base, 'dsh', 'AGENTS.md'), false],
    ['project', 'AGENTS.md', null, false],
    ['project', 'CLAUDE.md', 'AGENTS.md', false],
    ['project', join('pkg', 'AGENTS.md'), null, true],
    ['project', join('pkg', 'app', 'AGENTS.local.md'), null, false],
  ])
  assert.equal(fallback.body.files[4].content, null, 'an ignored file is not sent')
  assert.equal(fallback.body.files[5].content, '# Local\n')

  const chosen = await host.request(`instructions?cwd=${encodeURIComponent(project)}`)
  assert.equal(chosen.body.cwd, project)
  assert.deepEqual(chosen.body.files.map(file => file.displayPath).slice(2), ['AGENTS.md', 'CLAUDE.md'])
  const probe = await host.request(`instructions?cwd=${encodeURIComponent(base)}`)
  assert.equal(probe.body.cwd, nested, 'a directory without a live session cannot be selected')

  const alone = await mount().request('instructions')
  assert.equal(alone.body.cwd, null)
  assert.deepEqual(alone.body.directories, [])
  assert.deepEqual(alone.body.files.map(file => file.scope), ['user', 'user'])
})

test('unreadable instruction candidates are skipped without losing readable files', { skip: process.platform === 'win32' ? 'chmod does not deny Windows read access' : process.getuid?.() === 0 ? 'root bypasses filesystem permission checks' : false }, async t => {
  const { home, project, host } = await instructionFixture(t)
  const blockedFile = join(project, 'AGENTS.md')
  const blockedDirectory = join(home, '.dsh')
  await writeFile(blockedFile, '# Unreadable project rules')
  await writeFile(join(blockedDirectory, 'AGENTS.md'), '# Unreadable global rules')
  await writeFile(join(project, 'CLAUDE.md'), '# Readable rules')
  await chmod(blockedFile, 0)
  await chmod(blockedDirectory, 0)
  try {
    await assert.rejects(readFile(blockedFile), { code: 'EACCES' })
    await assert.rejects(stat(join(blockedDirectory, 'AGENTS.md')), { code: 'EACCES' })
    const result = await host.request('instructions')
    assert.equal(result.status, 200)
    assert.deepEqual(result.body.files.map(file => [file.displayPath, file.content]), [['CLAUDE.md', '# Readable rules']])
  } finally {
    await chmod(blockedDirectory, 0o700)
    await chmod(blockedFile, 0o600)
  }
})

test('looping instruction symlinks are skipped but root-marker failures remain errors', async t => {
  const { project, host } = await instructionFixture(t)
  const warn = t.mock.method(console, 'warn', () => {})
  try {
    await symlink('AGENTS.md', join(project, 'AGENTS.md'))
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
    t.skip('Windows symlink privilege is unavailable')
    return
  }
  await writeFile(join(project, 'CLAUDE.md'), '# Readable rules')
  const result = await host.request('instructions')
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.files.map(file => file.displayPath), ['CLAUDE.md'])
  await rm(join(project, '.git'), { recursive: true })
  await symlink('.git', join(project, '.git'))
  const brokenRoot = await host.request('instructions')
  assert.equal(brokenRoot.status, 502)
  assert.match(brokenRoot.body.error, /ELOOP/)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=instructions stage=instructions code=stat'],
    ['[memory-viewer] purpose=instructions stage=instructions code=discovery'],
  ])
})

test('instruction homes use whitespace defaults and expand supported tilde prefixes', async t => {
  const { home, host } = await instructionFixture(t)
  for (const [key, field, fallback, custom] of [
    ['DSH_HOME', 'dshHome', '.dsh', 'custom-dsh'],
    ['DSH_AGENTS_HOME', 'agentsHome', '.agents', 'custom-agents'],
  ]) {
    await mkdir(join(home, custom))
    for (const directory of [fallback, custom, '']) await writeFile(join(home, directory, 'AGENTS.md'), `${key}: ${directory}`)
    for (const [value, directory] of [[' \t ', fallback], [`~/${custom}`, custom], [`~\\${custom}`, custom], ['~', '']]) {
      process.env[key] = value
      const result = await host.request('instructions')
      assert.equal(result.status, 200, `${key}=${JSON.stringify(value)}`)
      assert.equal(result.body[field], directory === '' ? '~' : join('~', directory))
      const file = result.body.files.find(file => file.absolutePath === join(home, directory, 'AGENTS.md'))
      assert.equal(file?.content, `${key}: ${directory}`, `${key}=${JSON.stringify(value)}`)
    }
    process.env[key] = join(home, fallback)
  }
})

test('instruction size checks include decoded UTF-8 bytes and preserve stream boundaries', async t => {
  const { project, host } = await instructionFixture(t)
  const limit = 1024 * 1024
  const invalidUtf8 = Buffer.alloc(Math.ceil(limit / 3), 0xff)
  const exactLimit = 'x'.repeat(limit)
  const multibyte = 'a'.repeat(65535) + '界'.repeat(100000) + '🌍'.repeat(10000)
  await writeFile(join(project, 'AGENTS.md'), invalidUtf8)
  await writeFile(join(project, 'CLAUDE.md'), exactLimit)
  await writeFile(join(project, 'AGENTS.local.md'), multibyte)
  const result = await host.request('instructions')
  assert.equal(result.status, 200)
  const [oversized, exact, unicode] = result.body.files
  assert.equal(oversized.size, invalidUtf8.length)
  assert.equal(oversized.tooLarge, true)
  assert.equal(oversized.content, null)
  assert.equal(exact.size, limit)
  assert.equal(exact.tooLarge, false)
  assert.equal(exact.content, exactLimit)
  assert.equal(unicode.tooLarge, false)
  assert.equal(unicode.content, multibyte)
  assert.equal(unicode.size, Buffer.byteLength(multibyte, 'utf8'))
})

test('instructions route skips Hindsight settings and credential lookups while preserving file order', async t => {
  const { project, host: baseHost } = await instructionFixture(t)
  const nested = join(project, 'a', 'b')
  await mkdir(nested, { recursive: true })
  await writeFile(join(project, 'AGENTS.md'), '# Root')
  await writeFile(join(project, 'CLAUDE.md'), '  # Root\n')
  await writeFile(join(nested, 'AGENTS.local.md'), '# Leaf')

  const credCalls = []
  const configRead = t.mock.method(fs.promises, 'readFile')
  syncBuiltinESMExports()
  t.after(() => { configRead.mock.restore(); syncBuiltinESMExports() })

  const host = mount({}, {
    sessions: { list: () => [{ header: { cwd: nested } }] },
    credentials: { resolve: async (ref) => { credCalls.push(ref); return { value: 'tok', source: 'file' } } },
  })
  const result = await host.request('instructions')
  assert.equal(result.status, 200)
  assert.equal(credCalls.length, 0, 'instructions does not resolve Hindsight credentials')
  assert.equal(configRead.mock.callCount(), 0, 'instructions does not read Hindsight config file')
  assert.deepEqual(result.body.files.map(f => [f.displayPath, f.duplicateOf]), [
    ['AGENTS.md', null],
    ['CLAUDE.md', 'AGENTS.md'],
    [join('a', 'b', 'AGENTS.local.md'), null],
  ])
  assert.ok(baseHost)
})

test('gzip accepts duplicate Accept-Encoding entries and serves small responses uncompressed', async () => {
  const big = 'payload '.repeat(1000)
  globalThis.fetch = async () => json({ id: 'doc', original_text: big })
  const host = mount()
  const dup = await host.request('document?id=doc', { headers: { 'accept-encoding': 'gzip;q=0, gzip;q=1' } })
  assert.equal(dup.status, 200)
  assert.equal(dup.headers['content-encoding'], 'gzip')
  assert.equal(dup.body.originalText, big)

  globalThis.fetch = async () => json({ total_nodes: 3 })
  const small = await host.request('overview', { headers: { 'accept-encoding': 'gzip' } })
  assert.equal(small.status, 200)
  assert.equal(small.headers['content-encoding'], undefined)
  assert.equal(small.headers.vary, 'accept-encoding')
  assert.equal(Number(small.headers['content-length']), Buffer.byteLength(JSON.stringify(small.body)))
})

test('settings read and /settings snapshot URL and credential ref together across live config mutations', async () => {
  const config = { apiUrl: 'http://service-a.test', apiToken: '', bankId: 'bank-a', apiTokenEnv: 'REF_A' }
  const resolveGate = Promise.withResolvers()
  const describeGate = Promise.withResolvers()
  const resolvedRefs = []
  const host = fetchHost()
  const services = {
    credentials: {
      resolve: async (ref) => {
        resolvedRefs.push(ref)
        await resolveGate.promise
        return { value: `tok-${ref}`, source: 'store' }
      },
      describe: async (ref) => {
        await describeGate.promise
        return { exists: true, owner: ref === 'REF_A' ? 'owner-a' : 'owner-b' }
      },
    },
  }
  apply({ ...host.ctx, get: (name) => services[name] }, config)

  const seen = []
  globalThis.fetch = async (url, init) => {
    seen.push({ url: String(url), auth: init.headers.authorization })
    return json({ total_nodes: 1 })
  }
  const pendingOverview = host.request('overview')
  const pendingSettings = host.request('settings')
  await new Promise((r) => setImmediate(r))
  // Mutate the live config object held by the plugin while async lookups are pending.
  config.apiUrl = 'http://service-b.test'
  config.bankId = 'bank-b'
  config.apiTokenEnv = 'REF_B'
  resolveGate.resolve()
  describeGate.resolve()
  const [overviewRes, settingsRes] = await Promise.all([pendingOverview, pendingSettings])
  assert.equal(overviewRes.status, 200)
  assert.deepEqual(resolvedRefs, ['REF_A', 'REF_A'])
  assert.deepEqual(seen, [{ url: 'http://service-a.test/v1/default/banks/bank-a/stats?refresh=false', auth: 'Bearer tok-REF_A' }])
  assert.equal(settingsRes.status, 200)
  assert.equal(settingsRes.body.values.apiUrl, 'http://service-a.test')
  assert.equal(settingsRes.body.values.apiTokenEnv, 'REF_A')
  assert.equal(settingsRes.body.effective.apiUrl, 'http://service-a.test')
  assert.equal(settingsRes.body.effective.tokenRef, 'REF_A')
})

test('instructions metadata size matches the streamed file version even if modified mid-scan or in-place', async t => {
  const { project, host } = await instructionFixture(t)
  const first = join(project, 'AGENTS.md')
  const second = join(project, 'CLAUDE.md')
  await writeFile(first, '1')
  await writeFile(second, '1')

  const openStream = fs.createReadStream
  let mutatedFirst = false
  let mutatedSecond = false
  const spy = t.mock.method(fs, 'createReadStream', (path, options) => {
    if (path === first && !mutatedFirst) {
      mutatedFirst = true
      // Overwrite the currently opened file in place after handle.stat() and before reading.
      fs.writeFileSync(first, '12345678')
    }
    if (path === first && !mutatedSecond) {
      mutatedSecond = true
      fs.writeFileSync(second, '123456789012345678')
    }
    return openStream(path, options)
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })

  const result = await host.request('instructions')
  assert.equal(result.status, 200)
  const firstEntry = result.body.files.find((f) => f.displayPath === 'AGENTS.md')
  const secondEntry = result.body.files.find((f) => f.displayPath === 'CLAUDE.md')
  assert.ok(firstEntry)
  assert.equal(firstEntry.content, '12345678')
  assert.equal(firstEntry.size, 8)
  assert.ok(secondEntry)
  assert.equal(secondEntry.content, '123456789012345678')
  assert.equal(secondEntry.size, 18)
})

test('instructions skips deleted files and retries when a file grows past the limit mid-read', async t => {
  const { project, host } = await instructionFixture(t)
  const grown = join(project, 'AGENTS.md')
  const removed = join(project, 'CLAUDE.md')
  await writeFile(grown, '1')
  await writeFile(removed, 'temp')

  const openStream = fs.createReadStream
  let grewOnce = false
  let removedOnce = false
  const spy = t.mock.method(fs, 'createReadStream', (path, options) => {
    if (path === grown && !grewOnce) {
      grewOnce = true
      fs.writeFileSync(grown, 'x'.repeat(1024 * 1024 + 1))
    }
    if (path === removed && !removedOnce) {
      removedOnce = true
      fs.unlinkSync(removed)
    }
    return openStream(path, options)
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })

  const result = await host.request('instructions')
  assert.equal(result.status, 200)
  const grownEntry = result.body.files.find((f) => f.displayPath === 'AGENTS.md')
  assert.ok(grownEntry)
  assert.equal(grownEntry.tooLarge, true)
  assert.equal(grownEntry.size, 1024 * 1024 + 1)
  assert.equal(grownEntry.content, null)
  assert.equal(result.body.files.find((f) => f.displayPath === 'CLAUDE.md'), undefined)
})
