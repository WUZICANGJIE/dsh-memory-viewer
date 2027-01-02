import test, { beforeEach } from 'node:test'
import fs from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import { apply, ROUTES } from '../index.js'
import { configFile, fetchHost } from './support/fetch-host.mjs'

beforeEach(async t => {
  t.policyFile = await configFile(t)
  const upstream = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected upstream request'))
  t.after(() => assert.equal(upstream.mock.callCount(), 0))
  for (const key of ['HINDSIGHT_DISABLED', 'HINDSIGHT_OPT_IN_ONLY', 'HINDSIGHT_OPT_IN_PATHS',
    'HINDSIGHT_REQUIRE_GIT_REPO', 'HINDSIGHT_RESOLVE_WORKTREES', 'HINDSIGHT_DYNAMIC_BANK_ID', 'CLAUDE_PROJECT_DIR']) {
    const saved = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    })
  }
})

test('workspace policy is an exact viewer GET, empty without a workspace registry', async t => {
  const host = fetchHost()
  apply(host.ctx, {})
  assert.equal(ROUTES.workspacePolicy, '/api/memory-viewer/workspace-policy')
  assert.deepEqual(host.routes.get(ROUTES.workspacePolicy)?.methods, ['GET'])
  assert.deepEqual((await host.request('workspace-policy')).body, { workspaces: [] })
})

const base = join(tmpdir(), 'synthetic-workspaces')
const workspace = (id, path = join(base, id)) => ({ id, path, title: 'Private name', sessionIds: ['s1'] })

function mount(t, list, environments) {
  const host = fetchHost()
  const get = t.mock.fn(name => name === 'workspaceRegistry' ? { list, environments } : undefined)
  t.after(() => assert.ok(get.mock.calls.every(call => call.arguments[0] === 'workspaceRegistry')))
  apply({ ...host.ctx, get }, { bankId: 'viewer-bank', apiToken: 'viewer-secret' })
  return host
}

test('only current registry IDs are returned; an unreadable config leaves admission unknown', async t => {
  const rows = [workspace('w-1'), { id: 4 }, null, { id: '' }]
  const host = mount(t, () => rows)
  const result = await host.request('workspace-policy?workspaceId=other&cwd=/untrusted&path=/untrusted')
  assert.equal(result.status, 200)
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.deepEqual(result.body, { workspaces: [{ workspaceId: 'w-1', enabled: null }] })
  rows.splice(0, rows.length, workspace('w-2'))
  assert.deepEqual((await host.request('workspace-policy')).body, {
    workspaces: [{ workspaceId: 'w-2', enabled: null }],
  })
})

test('DSH 0.4 follows the default environment main directory, never a stale workspace path', async t => {
  const allowed = join(base, 'allowed')
  const excluded = join(base, 'excluded')
  await writeFile(t.policyFile, JSON.stringify({ paths: { [excluded]: { disabled: true } }, resolveWorktrees: false }))
  const rows = [
    { id: 'one', defaultEnvironmentId: 'env1' },
    { id: 'two', defaultEnvironmentId: 'env2', path: allowed },
    { id: 'gone', defaultEnvironmentId: 'deleted', path: allowed },
  ]
  const environments = {
    paths: new Map([['env1', allowed], ['env2', excluded]]),
    mainDirectory(id) {
      if (!this.paths.has(id)) throw new Error('unknown environment')
      return this.paths.get(id)
    },
  }
  const host = mount(t, () => rows, environments)
  const read = async () => (await host.request('workspace-policy')).body.workspaces
  const expected = [
    { workspaceId: 'one', enabled: true },
    { workspaceId: 'two', enabled: false },
    { workspaceId: 'gone', enabled: null },
  ]
  assert.deepEqual(await read(), expected)
  environments.paths.set('env1', excluded)
  assert.deepEqual(await read(), [{ workspaceId: 'one', enabled: false }, ...expected.slice(1)])
})

test('a failed registry never leaks raw errors to the response or warning', async t => {
  const warn = t.mock.method(console, 'warn', () => {})
  const host = mount(t, () => { throw new Error('private/path bank=secret') })
  assert.deepEqual((await host.request('workspace-policy')).body, { workspaces: [] })
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=workspacePolicy stage=workspace code=registry'],
  ])
})

async function policy(t, config, rows = [workspace('one')]) {
  await writeFile(t.policyFile, JSON.stringify({ apiToken: 'private-token', apiUrl: 'https://private.invalid', ...config }))
  const paths = new Map()
  const records = rows.map(row => {
    if (!row || typeof row !== 'object') return row
    const envId = row.defaultEnvironmentId ?? `env-${row.id}`
    if ('path' in row) paths.set(envId, row.path)
    return { id: row.id, defaultEnvironmentId: envId, title: row.title, sessionIds: row.sessionIds }
  })
  const environments = {
    mainDirectory(id) {
      if (!paths.has(id)) throw new Error('unknown environment')
      return paths.get(id)
    },
  }
  const host = mount(t, () => records, environments)
  const { status, body } = await host.request('workspace-policy?path=/untrusted&bank=viewer-bank')
  assert.equal(status, 200)
  return body.workspaces
}

test('global disabled precedes path overrides; file and dsh override environment in order', async t => {
  const enabled = [{ workspaceId: 'one', enabled: true }]
  const disabled = [{ workspaceId: 'one', enabled: false }]
  const paths = { [base]: { disabled: false } }
  assert.deepEqual(await policy(t, {}), enabled)
  process.env.HINDSIGHT_DISABLED = ' Yes '
  assert.deepEqual(await policy(t, {}), disabled)
  assert.deepEqual(await policy(t, { disabled: false }), enabled)
  assert.deepEqual(await policy(t, { disabled: true, paths }), disabled)
  assert.deepEqual(await policy(t, { disabled: true, harnesses: { dsh: { disabled: false } } }), enabled)
  assert.deepEqual(await policy(t, { disabled: false, harnesses: { dsh: { disabled: true } }, paths }), disabled)
})

test('paths use the longest directory boundary after normalization, merging DSH by key', async t => {
  const project = join(base, 'café')
  const nested = join(project, 'child')
  const paths = {
    [project + '/']: { disabled: true },
    [nested]: { disabled: true },
    '~/private': { disabled: true },
  }
  const dsh = { paths: { [nested]: { disabled: false } } }
  const rows = [workspace('a', project.normalize('NFD')), workspace('b', join(nested, 'sub')),
    workspace('c', project + '-copy'), workspace('d', join(homedir(), 'private'))]
  assert.deepEqual(await policy(t, { paths, harnesses: { dsh }, resolveWorktrees: false }, rows), [
    { workspaceId: 'a', enabled: false },
    { workspaceId: 'b', enabled: true },
    { workspaceId: 'c', enabled: true },
    { workspaceId: 'd', enabled: false },
  ])
})

test('opt-in accepts optInPaths and mapped paths, not paths.disabled=false; DSH replaces lists/maps', async t => {
  const rows = ['allowed', 'mapped', 'excluded', 'excluded-too', 'denied'].map(id => workspace(id))
  const dsh = {
    optInPaths: [join(base, 'allowed'), join(base, 'denied')],
    mapPathToBank: { [join(base, 'mapped')]: 'secret-bank' },
  }
  const config = {
    resolveWorktrees: false, optInOnly: true,
    optInPaths: [join(base, 'excluded')], mapPathToBank: { [join(base, 'excluded-too')]: 'old' },
    paths: { [base]: { disabled: false }, [join(base, 'denied')]: { disabled: true } },
    harnesses: { dsh },
  }
  assert.deepEqual(await policy(t, config, rows), [
    { workspaceId: 'allowed', enabled: true },
    { workspaceId: 'mapped', enabled: true },
    { workspaceId: 'excluded', enabled: false },
    { workspaceId: 'excluded-too', enabled: false },
    { workspaceId: 'denied', enabled: false },
  ])
  process.env.HINDSIGHT_OPT_IN_ONLY = '1'
  process.env.HINDSIGHT_OPT_IN_PATHS = ` , ${join(base, 'allowed')} , `
  assert.deepEqual(await policy(t, { resolveWorktrees: false }, rows.slice(0, 2)), [
    { workspaceId: 'allowed', enabled: true }, { workspaceId: 'mapped', enabled: false },
  ])
})

test('bank disabled follows path disabled only for known bank selection, never the viewer bank', async t => {
  const config = {
    resolveWorktrees: false, bankId: 'static',
    mapPathToBank: { [join(base, 'mapped')]: 'target' },
    paths: { [join(base, 'mapped')]: { disabled: true } },
    banks: { static: { disabled: true }, target: { disabled: true } },
    harnesses: { dsh: { banks: { target: { disabled: false } } } },
  }
  const rows = [workspace('direct'), workspace('mapped')]
  assert.deepEqual(await policy(t, config, rows), [
    { workspaceId: 'direct', enabled: false }, { workspaceId: 'mapped', enabled: true },
  ])
  assert.deepEqual(await policy(t, { ...config, dynamicBankId: true }, rows), [
    { workspaceId: 'direct', enabled: null }, { workspaceId: 'mapped', enabled: true },
  ])
})

test('Git gating distinguishes plain directories, ordinary repos and unresolved worktree pointers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-policy-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const rows = ['plain', 'repo', 'linked', 'mapped'].map(id => workspace(id, join(dir, id)))
  for (const row of rows) await mkdir(row.path)
  await mkdir(join(dir, 'repo', '.git'))
  await writeFile(join(dir, 'linked', '.git'), 'gitdir: never-follow-this-pointer')
  const mapPathToBank = { [join(dir, 'mapped')]: 'private' }
  assert.deepEqual(await policy(t, { requireGitRepo: true, mapPathToBank }, rows), [
    { workspaceId: 'plain', enabled: false }, { workspaceId: 'repo', enabled: true },
    { workspaceId: 'linked', enabled: null }, { workspaceId: 'mapped', enabled: true },
  ])
})

test('only ambiguous worktree fallback is unknown, not direct matches or explicit resolveWorktrees=false', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'policy-linked-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, '.git'), 'gitdir: /untrusted')
  const rows = [workspace('linked', dir)]
  const paths = { [base]: { disabled: true } }
  const optIn = { optInOnly: true, optInPaths: [base] }
  const unknown = [{ workspaceId: 'linked', enabled: null }]
  assert.deepEqual(await policy(t, { paths }, rows), unknown)
  assert.deepEqual(await policy(t, optIn, rows), unknown)
  assert.deepEqual(await policy(t, { paths: { [dir]: { disabled: true } } }, rows), [
    { workspaceId: 'linked', enabled: false },
  ])
  process.env.HINDSIGHT_RESOLVE_WORKTREES = 'off'
  assert.deepEqual(await policy(t, { paths }, rows), [{ workspaceId: 'linked', enabled: true }])
  assert.deepEqual(await policy(t, optIn, rows), [{ workspaceId: 'linked', enabled: false }])
})

test('bad registry paths stay unknown without hiding other IDs or exposing path-like IDs', async t => {
  await writeFile(t.policyFile, JSON.stringify({}))
  const paths = new Map([
    ['env-ok', join(base, 'ok')],
    ['env-relative', 'not-absolute'],
    ['env-path-id', join(base, 'ok')],
  ])
  const rows = [
    { id: 'ok', defaultEnvironmentId: 'env-ok' },
    { id: 'missing', defaultEnvironmentId: 'env-missing' },
    { id: 'relative', defaultEnvironmentId: 'env-relative' },
    { id: '/private/path', defaultEnvironmentId: 'env-path-id' },
    { id: 'failed', get defaultEnvironmentId() { throw new Error('private workspace') } },
  ]
  const environments = {
    mainDirectory(id) {
      if (!paths.has(id)) throw new Error('unknown environment')
      return paths.get(id)
    },
  }
  const host = mount(t, () => rows, environments)
  assert.deepEqual((await host.request('workspace-policy')).body.workspaces, [
    { workspaceId: 'ok', enabled: true }, { workspaceId: 'missing', enabled: null },
    { workspaceId: 'relative', enabled: null }, { workspaceId: 'failed', enabled: null },
  ])
})

test('malformed policy is unknown, including invalid sections and non-boolean admission switches', async t => {
  for (const config of [
    { disabled: 'false' }, { harnesses: { dsh: [] } }, { paths: [] }, { optInPaths: 'bad' },
    { optInOnly: 'no' }, { paths: { [base]: { disabled: 'no' } } }, { mapPathToBank: { [base]: true } },
  ]) {
    assert.deepEqual(await policy(t, config), [{ workspaceId: 'one', enabled: null }])
  }
})

test('native ctx.workspaceRegistry IDs survive a JSON parse error, without returning any config text', async t => {
  await writeFile(t.policyFile, '{"apiToken":"never-print",broken}')
  const warn = t.mock.method(console, 'warn', () => {})
  const host = fetchHost()
  apply({ ...host.ctx, workspaceRegistry: { list: () => [workspace('registered')] } }, {})
  assert.deepEqual((await host.request('workspace-policy')).body, {
    workspaces: [{ workspaceId: 'registered', enabled: null }],
  })
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['[memory-viewer] purpose=workspacePolicy stage=config code=invalid'],
  ])
})

test('missing or non-function environments.mainDirectory never falls back to legacy row.path', async t => {
  const allowed = join(base, 'allowed')
  await writeFile(t.policyFile, JSON.stringify({ resolveWorktrees: false }))
  let pathReads = 0
  const legacyRow = {
    id: 'legacy',
    defaultEnvironmentId: 'env-1',
    get path() { pathReads++; return allowed },
  }
  for (const environments of [undefined, {}, { mainDirectory: 'not-a-function' }]) {
    const host = mount(t, () => [legacyRow], environments)
    assert.deepEqual((await host.request('workspace-policy')).body, {
      workspaces: [{ workspaceId: 'legacy', enabled: null }],
    })
  }
  assert.equal(pathReads, 0, 'legacy row.path must never be read')
})

test('workspace-policy deduplicates shared directories and ancestor lstat probes within one request', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-policy-dedup-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const excluded = join(dir, 'excluded')
  const plainParent = join(dir, 'a', 'b', 'plain')
  const repo = join(dir, 'a', 'b', 'repo')
  const repoPkgA = join(repo, 'packages', 'a')
  const repoPkgB = join(repo, 'packages', 'b')
  await mkdir(excluded, { recursive: true })
  await mkdir(join(repo, '.git'), { recursive: true })
  await mkdir(repoPkgA, { recursive: true })
  await mkdir(repoPkgB, { recursive: true })

  const envPaths = new Map()
  const rows = []
  for (let i = 0; i < 6; i++) {
    const sub = join(plainParent, `p-${i}`)
    await mkdir(sub, { recursive: true })
    rows.push({ id: `plain-${i}`, defaultEnvironmentId: `env-p-${i}` })
    envPaths.set(`env-p-${i}`, sub)
  }
  for (let i = 0; i < 4; i++) {
    rows.push({ id: `shared-${i}`, defaultEnvironmentId: `env-s-${i}` })
    envPaths.set(`env-s-${i}`, repoPkgA)
  }
  rows.push({ id: 'repo-b', defaultEnvironmentId: 'env-b' })
  envPaths.set('env-b', repoPkgB)
  rows.push({ id: 'ex', defaultEnvironmentId: 'env-ex' })
  envPaths.set('env-ex', excluded)

  await writeFile(t.policyFile, JSON.stringify({ paths: { [excluded]: { disabled: true } } }))
  const environments = { mainDirectory: id => envPaths.get(id) }
  const host = mount(t, () => rows, environments)

  const seenPaths = new Map()
  const origLstat = fs.promises.lstat
  const spy = t.mock.method(fs.promises, 'lstat', function (...args) {
    const key = String(args[0])
    seenPaths.set(key, (seenPaths.get(key) ?? 0) + 1)
    return origLstat.apply(this, args)
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })

  const res = await host.request('workspace-policy')
  assert.equal(res.status, 200)
  assert.deepEqual(res.body.workspaces, [
    ...Array.from({ length: 6 }, (_, i) => ({ workspaceId: `plain-${i}`, enabled: true })),
    ...Array.from({ length: 4 }, (_, i) => ({ workspaceId: `shared-${i}`, enabled: true })),
    { workspaceId: 'repo-b', enabled: true },
    { workspaceId: 'ex', enabled: false },
  ])
  const duplicates = [...seenPaths.entries()].filter(([, count]) => count > 1)
  assert.deepEqual(duplicates, [], `expected each marker path to be lstat'd once per request, got duplicates: ${JSON.stringify(duplicates)}`)
})

test('aborting workspace-policy cancels pending ancestor probes without logging a warning', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'workspace-policy-abort-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const deep = join(dir, 'a', 'b', 'c')
  await mkdir(deep, { recursive: true })
  await writeFile(t.policyFile, JSON.stringify({ requireGitRepo: true }))
  const warn = t.mock.method(console, 'warn', () => {})
  const host = mount(t, () => [{ id: 'w', defaultEnvironmentId: 'env' }], { mainDirectory: () => deep })

  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let probes = 0
  const origLstat = fs.promises.lstat
  const spy = t.mock.method(fs.promises, 'lstat', async function (...args) {
    probes++
    if (probes === 1) {
      started.resolve()
      await release.promise
    }
    return origLstat.apply(this, args)
  })
  syncBuiltinESMExports()
  t.after(() => { spy.mock.restore(); syncBuiltinESMExports() })

  const controller = new AbortController()
  const pending = host.request('workspace-policy', { signal: controller.signal })
  await started.promise
  controller.abort()
  release.resolve()
  const result = await pending
  assert.equal(result.status, 499)
  assert.equal(probes, 1, 'aborted request stops before probing further markers or ancestors')
  assert.equal(warn.mock.callCount(), 0)

  const listGate = Promise.withResolvers()
  const listStarted = Promise.withResolvers()
  const readSpy = t.mock.method(fs.promises, 'readFile')
  syncBuiltinESMExports()
  t.after(() => { readSpy.mock.restore(); syncBuiltinESMExports() })
  const listHost = mount(t, async () => {
    listStarted.resolve()
    await listGate.promise
    return [{ id: 'w', defaultEnvironmentId: 'env' }]
  }, { mainDirectory: () => deep })
  const controller2 = new AbortController()
  const pending2 = listHost.request('workspace-policy', { signal: controller2.signal })
  await listStarted.promise
  controller2.abort()
  listGate.resolve()
  assert.equal((await pending2).status, 499)
  assert.equal(readSpy.mock.callCount(), 0, 'aborting during registry.list skips reading coding-agent.json')
  assert.equal(warn.mock.callCount(), 0)
})