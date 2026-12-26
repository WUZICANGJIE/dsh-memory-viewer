/** @typedef {import('./types/host.js').ClientContext} ClientContext */
/** @typedef {import('./types/host.js').QuickServices} QuickServices */
/** @typedef {import('./types/host.js').Translate} Translate */

import { ROUTES } from '../../shared/routes.js'
import { createDataHooks } from './data.js'

const BUNDLE = '@vectorize-io/hindsight-coding-agents'
const MODULE = `${BUNDLE}/dsh`

/** @param {QuickServices['remote']['pluginManager']} manager */
async function readStatus(manager) {
  const [bundles, plugins] = await Promise.all([manager.listBundles({ names: [BUNDLE] }), manager.listPlugins()])
  if (!bundles.ok || !plugins.ok) return null
  const bundle = bundles.value.find(item => item.name === BUNDLE)
  if (!bundle || bundle.availability === 'missing') return null
  const row = bundle.rows.find(item => item.moduleName === MODULE)
  if (!row) return null
  const live = plugins.value.find(item => item.moduleName === MODULE)
  // Disabling a bundle removes its loader row; absence alone does not mean uninstalled.
  const active = live && live.entryId === row.entryId && live.enabled && live.fiberPhase === 'active'
  let status = 'unknown'
  if (!bundle.error && bundle.enabled === true && active) status = 'active'
  if (!bundle.error && bundle.enabled === false && (!live || !live.enabled)) status = 'off'
  const locked = !!bundle.readOnlyReason || typeof manager.setBundleEnabled !== 'function'
  return { enabled: bundle.enabled, status, locked, busy: false, failed: false }
}

/** One snapshot shared by all slot instances, scoped to a single Host connection.
 * @param {QuickServices} ctx
 */
function quickStore(ctx) {
  const manager = ctx.remote.pluginManager
  const generation = ctx.connection.generation
  const listeners = new Set()
  /** @type {Awaited<ReturnType<typeof readStatus>>} */
  let state = null
  let revision = 0
  function publish(next) {
    state = next
    for (const notify of listeners) notify()
  }
  async function refresh() {
    if (state?.busy || !generation.getSnapshot()) return
    const request = ++revision
    const next = await readStatus(manager).catch(() => null)
    if (request !== revision) return
    if (next && state?.status === 'restart') next.status = 'restart'
    publish(next)
  }
  function reset() {
    revision++
    publish(null)
    void refresh()
  }
  async function change(enabled) {
    if (!state || state.busy || state.locked || enabled === state.enabled) return
    if (state.status !== 'active' && state.status !== 'off') return
    const previous = state
    const request = ++revision
    publish({ ...state, busy: true })
    let application
    try {
      const result = await manager.setBundleEnabled(BUNDLE, enabled)
      if (result.ok) application = result.value.application
    } catch { /* A dropped reply can still mean a persisted change. Always re-read. */ }
    if (request !== revision) return
    const next = await readStatus(manager).catch(() => ({ ...previous, status: 'unknown' }))
    if (request !== revision) return
    if (next) {
      if (application === 'restart-required') next.status = 'restart'
      else next.failed = application !== 'applied' || next.status !== (enabled ? 'active' : 'off')
    }
    publish(next)
  }
  const unsubscribe = generation.subscribe(reset)
  const off = ctx.remote.$on('plugin-manager/changed', refresh)
  void refresh()
  return {
    change, getSnapshot: () => state,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
    dispose() { revision++; unsubscribe(); off(); listeners.clear(); state = null },
  }
}

/** DSH owns the single workspace picker. Only touch its immediately preceding
 * chip in the same hero row as our options slot, never a picker menu item.
 * @param {Element | null} marker
 */
function attachBadge(marker) {
  const options = marker?.closest('[data-slot="conversation.hero.options"]')
  const row = options?.parentElement?.parentElement
  const picker = row?.querySelector(':scope > [data-slot="conversation.hero.workspace"]')
  const chip = picker?.previousElementSibling
  if (!chip?.matches('button[aria-haspopup="menu"][aria-expanded]') || chip.children.length !== 3 ||
      !chip.lastElementChild?.matches('svg + span + svg')) return null
  const badge = document.createElement('span')
  badge.className = 'hv-workspaceMemory'
  badge.setAttribute('role', 'img')
  chip.insertBefore(badge, chip.lastElementChild)
  return badge
}

/** @param {typeof import('react')} React
 * @param {import('./types/host.js').HostRequire} resolve
 * @param {NonNullable<import('./types/host.js').Primitives['Switch']>} Switch
 * @param {import('./types/host.js').Icon} Icon
 */
export function createQuickControls(React, resolve, Switch, Icon) {
  let createPortal
  try { createPortal = resolve('react-dom')?.createPortal } catch { return null }
  if (typeof createPortal !== 'function') return null
  const portal = createPortal
  const h = React.createElement
  const { useApi } = createDataHooks(React)

  /** @param {ClientContext & QuickServices} child @param {Translate} t */
  function install(child, t) {
    const store = quickStore(child)
    const useStatus = () => React.useSyncExternalStore(store.subscribe, store.getSnapshot)

    function Trailing({ wide, useRemoteAccess }) {
      const allowed = useRemoteAccess('pluginManager/setBundleEnabled')
      const state = useStatus()
      const marker = React.useRef(/** @type {HTMLSpanElement | null} */ (null))
      const [row, setRow] = React.useState(/** @type {Element | null} */ (null))
      React.useLayoutEffect(() => {
        const button = marker.current?.closest('nav > div > button[aria-describedby]')
        setRow(button?.parentElement ?? null)
      }, [wide])
      if (!wide) return null
      const anchor = h('span', { hidden: true, ref: marker })
      if (!row || !state) return anchor
      const locked = !allowed || state.locked
      const reason = state.busy ? 'saving' : state.failed ? 'failed' : locked ? 'locked' : state.status
      const control = h(Switch, {
        checked: state.enabled, disabled: locked || state.busy || state.status === 'restart' || state.status === 'unknown',
        label: t('quick.label'), title: t(`quick.${reason}`), onChange: store.change,
      })
      // Portal events still bubble through React's viewer button, unlike native DOM events.
      return h(React.Fragment, null, anchor, portal(
        h('span', { className: 'hv-quickSwitch', onClick: event => event.stopPropagation() }, control), row))
    }

    function Hero({ sessionId, useWorkspaces }) {
      const state = useStatus()
      const marker = React.useRef(/** @type {HTMLSpanElement | null} */ (null))
      const [badge, setBadge] = React.useState(/** @type {HTMLElement | null} */ (null))
      // Same owning-session lookup as ConversationContent, scoped to this slot, not the window.
      const workspace = useWorkspaces(snapshot => snapshot.items.find(item => item.sessionIds.includes(sessionId)))
      const workspaceId = workspace?.workspaceId
      const visible = !!state && !!workspaceId
      React.useLayoutEffect(() => {
        const node = visible ? attachBadge(marker.current) : null
        setBadge(node)
        return () => node?.remove()
      }, [visible])
      // The projected main directory can change without a new workspace ID.
      // Use it only for invalidation; policy requests carry no client paths.
      const reload = JSON.stringify([workspaceId, workspace?.path])
      const result = useApi(ROUTES.workspacePolicy, visible ? {} : null, { reload })
      const rows = result.current && !result.loading ? result.data?.workspaces : null
      let status = state?.status ?? 'unknown'
      if (status === 'active') {
        const enabled = Array.isArray(rows) ? rows.find(item => item?.workspaceId === workspaceId)?.enabled : null
        status = enabled === true ? 'allowed' : enabled === false ? 'excluded' : 'unknown'
      }
      const description = t(`quick.${status}`)
      React.useLayoutEffect(() => {
        if (!badge) return
        badge.title = description
        badge.setAttribute('aria-label', description)
        badge.dataset.enabled = status === 'allowed' ? 'true' : status === 'excluded' || status === 'off' ? 'false' : 'unknown'
      }, [badge, status, description])
      return h(React.Fragment, null, h('span', { hidden: true, ref: marker }), badge && portal(h(Icon, { size: 15 }), badge))
    }

    const hero = child.slots.inject('conversation.hero.options', () =>
      child.slots.register({ name: 'conversation.hero.options', id: 'memory-viewer' }, props =>
        typeof props.useWorkspaces === 'function' && props.sessionId ? h(Hero, props) : null))
    const sidebar = child.slots.inject('sidebar.panellist.trailing', () =>
      child.slots.register({ name: 'sidebar.panellist.trailing', id: 'memory-viewer' }, Trailing))
    return () => { hero(); sidebar(); store.dispose() }
  }

  /** @param {ClientContext} ctx @param {Translate} t */
  return (ctx, t) => {
    ctx.inject?.(['slots', 'connection', 'remote', 'remote.pluginManager', 'remoteAccess'], child => {
      child.remoteAccess.whenAccess('pluginManager/listBundles', () => install(child, t))
    })
  }
}
