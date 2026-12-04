import { gunzipSync } from 'node:zlib'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Isolate the settings reader, including its environment and missing-file fallback. */
export async function configFile(t, body) {
  const dir = await mkdtemp(join(tmpdir(), 'memory-viewer-settings-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const path = join(dir, 'coding-agent.json')
  if (body !== undefined) await writeFile(path, JSON.stringify(body))
  for (const key of ['HINDSIGHT_CONFIG', 'HINDSIGHT_API_URL', 'HINDSIGHT_API_TOKEN', 'HINDSIGHT_BANK_ID']) {
    const saved = process.env[key]
    delete process.env[key]
    t.after(() => {
      if (saved === undefined) delete process.env[key]
      else process.env[key] = saved
    })
  }
  process.env.HINDSIGHT_CONFIG = path
  return path
}

/** In-process model of DSH's /api admission and exact Fetch route registry. */
export function fetchHost() {
  const routes = new Map()
  const rawRoutes = new Map()
  const disposers = []
  function effect(setup) {
    const dispose = setup()
    disposers.push(dispose)
    return dispose
  }
  const webServer = {
    register(route) {
      rawRoutes.set(route.path, route)
      return () => rawRoutes.delete(route.path)
    },
  }
  const registry = {
    register(route) {
      return effect(() => {
        if (routes.has(route.path)) throw new Error('duplicate Fetch route')
        routes.set(route.path, route)
        return async () => { routes.delete(route.path) }
      })
    },
  }
  const ctx = { effect, webServer, connection: { fetch: registry } }
  // The peer is an admission result supplied by the test, independent of headers.
  async function dispatch(request, peer = { principal: { kind: 'owner' } }) {
    if (peer === null) return new Response('unauthorized', { status: 401 })
    const route = routes.get(new URL(request.url).pathname)
    if (!route?.methods.includes(request.method)) return new Response('not found', { status: 404 })
    if (peer.principal.kind !== 'owner') return new Response('forbidden', { status: 403 })
    return route.fetch(request)
  }
  async function dispose() {
    for (const cleanup of disposers.splice(0).reverse()) await cleanup()
  }
  async function request(path, init) {
    const response = await dispatch(new Request(`http://localhost/api/memory-viewer/${path}`, init))
    const headers = Object.fromEntries(response.headers)
    const bytes = Buffer.from(await response.arrayBuffer())
    const data = headers['content-encoding'] === 'gzip' ? gunzipSync(bytes) : bytes
    return { status: response.status, headers, body: data.length ? JSON.parse(data.toString()) : null }
  }
  return { ctx, routes, rawRoutes, dispatch, dispose, request }
}
