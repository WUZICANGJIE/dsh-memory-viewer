import test, { afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { apply, Config, DEFAULT_TOKEN_REF } from '../index.js'
import { configFile, fetchHost } from './support/fetch-host.mjs'

const originalFetch = globalThis.fetch
afterEach(() => { globalThis.fetch = originalFetch })
const json = (body, status = 200) => new Response(JSON.stringify(body), { status })

function mount(config, services = {}) {
  const host = fetchHost()
  const configured = []
  apply({
    ...host.ctx,
    get: (name) => services[name],
    fiber: { entry: { options: { id: 'memory-viewer-row' } } },
    inject: (deps, callback) => callback({ settings: { configure: (...args) => { configured.push(args); return () => {} } }, effect: host.ctx.effect }),
  }, config)
  return { request: host.request, configured }
}

test('Config makes the GUI fields volatile and keeps the legacy token a secret', () => {
  const parsed = Config({ apiUrl: 'http://a.test', bankId: 'b' })
  for (const field of ['apiUrl', 'apiTokenEnv', 'bankId']) assert.equal(typeof parsed[field]?.get, 'function', `${field} is volatile`)
  assert.equal(Config.dict.apiToken.meta.role, 'secret')
  assert.equal(Config.dict.apiTokenEnv.meta.role, 'credential-ref')
  assert.throws(() => Config({ apiTokenEnv: 'NOT VALID' }))
})

test('settings describe row values, fallbacks and the token source without the token', async (t) => {
  const path = await configFile(t, { apiUrl: 'http://file.test:18888/', apiToken: 'file-secret', bankId: 'file-bank' })
  const credentials = { resolve: async () => undefined, describe: async () => ({ configured: false, writable: true }) }
  const host = mount(Config({ apiUrl: 'http://row.test/', bankId: '' }), { credentials })
  const { status, body } = await host.request('settings')
  assert.equal(status, 200)
  assert.equal(body.namespace, 'memory-viewer-row', 'forms address the profile entry id')
  assert.deepEqual(body.values, { apiUrl: 'http://row.test/', apiTokenEnv: '', bankId: '' })
  assert.equal(body.effective.apiUrl, 'http://row.test')
  assert.deepEqual(body.effective.sources, { apiUrl: 'settings', bankId: 'file', apiToken: 'file', apiTokenDetail: null })
  assert.deepEqual(body.fallback, { apiUrl: { value: 'http://file.test:18888', source: 'file' }, bankId: { value: 'file-bank', source: 'file' } })
  assert.equal(body.configFile.found, true)
  assert.equal(body.configFile.path.replace(/^~(?=[\\/])/, () => homedir()), path)
  assert.deepEqual(body.token, { configured: false, writable: true, source: null })
  assert.equal(body.effective.tokenRef, DEFAULT_TOKEN_REF)
  assert.ok(!JSON.stringify(body).includes('file-secret'))
  assert.deepEqual(host.configured.map(([policy]) => policy), [{ auto: false }], 'the generated form is turned off')
})

test('a saved DSH credential outranks the legacy row and file tokens and is resolved per request', async (t) => {
  await configFile(t, { apiUrl: 'http://file.test', apiToken: 'file-secret' })
  let stored = 'stored-1'
  const refs = []
  const credentials = { resolve: async (ref) => { refs.push(ref); return stored ? { value: stored, source: 'file' } : undefined }, describe: async () => ({ configured: !!stored, writable: true, source: 'file' }) }
  const headers = []
  globalThis.fetch = async (_url, init) => { headers.push(init.headers.authorization); return json({ banks: [], total: 0 }) }
  const config = Config({ apiTokenEnv: 'MY_HINDSIGHT', apiToken: 'legacy-secret' })
  const host = mount(config, { credentials })
  await host.request('banks')
  stored = 'stored-2'
  await host.request('banks')
  stored = ''
  await host.request('banks')
  assert.deepEqual(headers, ['Bearer stored-1', 'Bearer stored-2', 'Bearer legacy-secret'])
  const described = await host.request('settings')
  assert.deepEqual(refs, Array(4).fill('MY_HINDSIGHT'), 'each request resolves its credential once')
  assert.equal(described.body.legacyToken, true)
  assert.equal(described.body.effective.sources.apiToken, 'config')
})

test('volatile edits apply to the next request without remounting', async (t) => {
  await configFile(t)
  const urls = []
  globalThis.fetch = async (url) => { urls.push(String(url)); return json({ banks: [{ bank_id: 'x' }], total: 1 }) }
  const config = Config({ apiUrl: 'http://one.test' })
  const host = mount(config)
  await host.request('banks')
  config.apiUrl[Object.getOwnPropertySymbols(config.apiUrl)[0]]('http://two.test')
  const banks = await host.request('banks')
  assert.deepEqual(urls.map((url) => new URL(url).host), ['one.test', 'two.test'])
  assert.equal(banks.body.defaultBank, 'default')
})

test('the connection check reports banks, a missing default, auth refusal and unreachable servers', async (t) => {
  await configFile(t, { apiUrl: 'http://file.test', bankId: 'gone' })
  globalThis.fetch = async (url) => {
    assert.match(String(url), /\/v1\/default\/banks\?limit=100&offset=0$/)
    return json({ banks: [{ bank_id: 'a' }, { bank_id: 'b' }], total: 2 })
  }
  let result = await mount(Config({})).request('check')
  assert.deepEqual(result.body, { apiUrl: 'http://file.test', bankId: 'gone', ok: true, banks: ['a', 'b'], total: 2, bankFound: false })

  globalThis.fetch = async () => json({ banks: [{ bank_id: 'a' }], total: 500 })
  result = await mount(Config({})).request('check')
  assert.equal(result.body.bankFound, null, 'absence on a partial page proves nothing')

  globalThis.fetch = async () => json({ detail: 'bad token' }, 401)
  result = await mount(Config({})).request('check')
  assert.equal(result.status, 200)
  assert.deepEqual([result.body.ok, result.body.code], [false, 'auth'])

  globalThis.fetch = async () => { throw new TypeError('fetch failed') }
  result = await mount(Config({})).request('check')
  assert.deepEqual([result.body.ok, result.body.code], [false, 'unreachable'])
})

test('without a credential service the token reference falls back to its environment variable', async (t) => {
  await configFile(t, { apiToken: 'file-secret' })
  process.env.HINDSIGHT_API_TOKEN = 'env-secret'
  const headers = []
  globalThis.fetch = async (_url, init) => { headers.push(init.headers.authorization); return json({ banks: [], total: 0 }) }
  const host = mount(Config({}))
  await host.request('banks')
  const described = await host.request('settings')
  assert.deepEqual(headers, ['Bearer env-secret'])
  assert.equal(described.body.credentials, false)
  assert.equal(described.body.effective.sources.apiToken, 'env')
})

test('a token that cannot be a header value never reaches fetch or the browser', async (t) => {
  await configFile(t, { apiUrl: 'http://file.test' })
  let calls = 0
  globalThis.fetch = async () => { calls++; return json({ banks: [], total: 0 }) }
  for (const token of ['abc\u0000LEAK-NUL', 'abc\nLEAK-NL', 'abc LEAK-WIDE']) {
    const credentials = { resolve: async () => ({ value: token, source: 'file' }), describe: async () => ({ configured: true, writable: true }) }
    const host = mount(Config({}), { credentials })
    for (const route of ['banks', 'check', 'overview']) {
      const { body } = await host.request(route)
      assert.ok(!JSON.stringify(body).includes('LEAK'), `${route} must not echo the token`)
    }
    assert.equal((await host.request('check')).body.code, 'token')
  }
  assert.equal(calls, 0, 'the invalid header is refused before fetch')
})

test('upstream and transport error text is scrubbed of the token', async (t) => {
  await configFile(t, { apiUrl: 'http://file.test', apiToken: 'echoed-secret' })
  globalThis.fetch = async () => json({ detail: 'bad token echoed-secret' }, 401)
  let host = mount(Config({}))
  let response = await host.request('banks')
  assert.equal(response.status, 401)
  assert.equal(response.body.error, 'bad token [redacted]')
  globalThis.fetch = async () => { throw new TypeError('socket closed after echoed-secret') }
  host = mount(Config({}))
  response = await host.request('check')
  assert.ok(!JSON.stringify(response.body).includes('echoed-secret'))
  assert.match(response.body.error, /\[redacted\]/)
})

test('settings route resolves and describes credentials concurrently with one service lookup', async (t) => {
  await configFile(t, { apiUrl: 'http://file.test' })
  const describeStarted = Promise.withResolvers()
  const resolveStarted = Promise.withResolvers()
  const credentials = {
    resolve: async () => {
      resolveStarted.resolve()
      await describeStarted.promise
      return { value: 'tok', source: 'file' }
    },
    describe: async () => {
      describeStarted.resolve()
      await resolveStarted.promise
      return { configured: true, writable: true, source: 'file' }
    },
  }
  let lookups = 0
  const host = mount(Config({}), { get credentials() { lookups++; return credentials } })
  const { status, body } = await host.request('settings')
  assert.equal(status, 200)
  assert.equal(lookups, 1)
  assert.equal(body.effective.sources.apiToken, 'credential')
  assert.equal(body.token.configured, true)
})

test('settings route looks up credentials once even when the service is missing or throws', async (t) => {
  await configFile(t, { apiUrl: 'http://file.test' })
  const warn = t.mock.method(console, 'warn', () => {})

  let missingLookups = 0
  const missingHost = mount(Config({}), { get credentials() { missingLookups++; return undefined } })
  const missing = await missingHost.request('settings')
  assert.equal(missing.status, 200)
  assert.equal(missing.body.credentials, false)
  assert.equal(missingLookups, 1)
  assert.equal(warn.mock.callCount(), 0)

  let failingLookups = 0
  const failingHost = mount(Config({}), { get credentials() { failingLookups++; throw new Error('service down') } })
  const failing = await failingHost.request('settings')
  assert.equal(failing.status, 200)
  assert.equal(failing.body.credentials, false)
  assert.equal(failing.body.token.writable, false)
  assert.equal(failingLookups, 1)
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=settings stage=credentials code=lookup'],
  ])
})
