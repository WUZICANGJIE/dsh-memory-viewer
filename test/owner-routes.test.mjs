import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, ROUTES } from '../index.js'
import { configFile, fetchHost } from './support/fetch-host.mjs'

const localRequest = (path, method = 'GET') => new Request(new URL(path, 'http://127.0.0.1'), { method })

test('every viewer read goes through DSH owner-only exact GET dispatch', { timeout: 5000 }, async t => {
  const project = await mkdtemp(join(tmpdir(), 'viewer-owner-'))
  t.after(() => rm(project, { recursive: true, force: true }))
  await mkdir(join(project, '.git'))
  await writeFile(join(project, 'AGENTS.md'), 'Fixture owner instructions')
  await configFile(t)
  for (const key of ['DSH_HOME', 'DSH_AGENTS_HOME']) {
    const saved = process.env[key]
    process.env[key] = join(project, key)
    t.after(() => {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    })
  }

  const host = fetchHost()
  const sessions = { list: () => [{ header: { cwd: project } }] }
  const credentials = { resolve: () => undefined, describe: () => ({}) }
  const get = t.mock.fn(name => ({ credentials, sessions })[name])
  const upstream = t.mock.method(globalThis, 'fetch', async () => Response.json({ banks: [{ bank_id: 'fixture' }] }))
  const open = t.mock.method(fs, 'createReadStream')
  const configRead = t.mock.method(fs.promises, 'readFile')
  const stat = t.mock.method(fs.promises, 'stat')
  syncBuiltinESMExports()
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports() })

  apply({ ...host.ctx, get }, { apiUrl: 'http://upstream.invalid', bankId: 'fixture' })
  assert.equal(host.rawRoutes.size, 0, 'viewer registered a raw webServer route outside owner dispatch')
  assert.deepEqual([...host.routes.keys()].sort(), Object.values(ROUTES).sort())
  for (const path of Object.values(ROUTES)) {
    const route = host.routes.get(path)
    assert.deepEqual(route.methods, ['GET'], path)
    assert.equal(route.requestBody, 'buffered', path)
    assert.equal(typeof route.fetch, 'function', path)
    assert.equal((await host.dispatch(localRequest(path), null)).status, 401, path)
    assert.equal((await host.dispatch(localRequest(path), { principal: { kind: 'agent' } })).status, 403, path)
    for (const method of ['POST', 'HEAD']) {
      assert.equal((await host.dispatch(localRequest(path, method))).status, 404, path)
    }
  }
  const aborted = new Request(localRequest(ROUTES.instructions), { signal: AbortSignal.abort() })
  const cancelled = await host.dispatch(aborted)
  assert.equal(cancelled.status, 499)
  assert.equal(cancelled.body, null)
  for (const spy of [get, configRead, stat, open, upstream]) assert.equal(spy.mock.callCount(), 0)

  const banks = await host.dispatch(localRequest(ROUTES.banks))
  assert.ok(banks instanceof Response)
  assert.deepEqual((await banks.json()).banks, [{ bank_id: 'fixture' }])
  assert.equal(upstream.mock.callCount(), 1)
  const instructions = await host.dispatch(localRequest(ROUTES.instructions))
  assert.deepEqual((await instructions.json()).files.map(file => file.content), ['Fixture owner instructions'])
  assert.equal(open.mock.callCount(), 1)
  assert.equal((await host.dispatch(localRequest(ROUTES.settings))).status, 200)

  await host.dispose()
  assert.equal(host.routes.size, 0)
  assert.equal((await host.dispatch(localRequest(ROUTES.banks))).status, 404)
})

test('an absent or incompatible Fetch registry leaves no viewer route', () => {
  for (const connection of [undefined, { requestRejection: () => undefined }, { fetch: { register: true } }]) {
    const host = fetchHost()
    assert.throws(() => apply({ ...host.ctx, connection }, {}), /connection\.fetch\.register/)
    assert.equal(host.rawRoutes.size, 0)
    assert.equal(host.routes.size, 0)
  }
})
