import { EN, ZH } from './locale.js'
import { createDraftMemory } from './settings.js'
import CSS from './styles.css'

/** @typedef {import('./types/host.js').Translate} Translate */
/** @typedef {() => boolean} OpenSettings */
/**
 * @typedef {{t: Translate, forms: import('./types/host.js').SettingsServices['configForms'],
 *   credentials: import('./types/settings.js').CredentialWriter | null, memory: import('./types/settings.js').DraftMemory | null,
 *   current?: () => boolean}} SettingsPageProps
 */

const NS = 'dsh-memory-viewer'
const PANEL_ID = 'memory-viewer'
const PACKAGE_NAME = 'dsh-memory-viewer'

/**
 * Publish optional controls to the already mounted panel as Host services
 * and permissions arrive or disappear.
 * @template T
 * @param {T} initial
 */
function createLink(initial) {
  let value = initial
  const listeners = new Set()
  return {
    get: () => value,
    /** @param {T} next */
    set(next) {
      if (Object.is(value, next)) return
      value = next
      for (const listener of listeners) listener()
    },
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
  }
}
/** @typedef {ReturnType<typeof createLink<OpenSettings | null>>} SettingsLink */
/** @typedef {import('./types/host.js').PanelSwitch} PanelSwitch */

/** Shared registration also keeps the fallback independent of Host controls.
 * @param {typeof import('react')} React
 * @param {import('./types/host.js').UIComponent<import('./types/host.js').IconProps>} Icon
 * @param {import('./types/host.js').UIComponent<{t: Translate, settings: SettingsLink, quickSwitch: import('react').ReactNode}>} Page
 * @param {import('./types/host.js').UIComponent<SettingsPageProps> | null} [SettingsPage]
 * @param {((ctx: import('./types/host.js').ClientContext, t: Translate, setSwitch: (control: PanelSwitch | null) => void) => void) | null} [quick]
 * @returns {import('./types/host.js').ClientPlugin}
 */
export function createPanelPlugin(React, Icon, Page, SettingsPage = null, quick = null) {
  const h = React.createElement
  return {
    inject: ['slots', 'locale'],
    apply(ctx) {
      const styleId = 'dsh-memory-viewer/styles'
      ctx.effect(() => {
        if (document.querySelector(`style[data-plugin-style="${styleId}"]`) !== null) return () => {}
        const style = document.createElement('style')
        style.dataset.pluginStyle = styleId
        style.textContent = CSS
        document.head.appendChild(style)
        return () => {
          style.remove()
        }
      }, 'memory-viewer: styles')

      ctx.effect(() => ctx.locale.register(NS, { en: EN, zh: ZH }), 'memory-viewer: dictionaries')
      const t = ctx.locale.bind(NS)
      const settings = createLink(/** @type {OpenSettings | null} */ (null))
      const control = createLink(/** @type {PanelSwitch | null} */ (null))

      function Panel({ useRemoteAccess }) {
        const Switch = React.useSyncExternalStore(control.subscribe, control.get)
        const quickSwitch = Switch && typeof useRemoteAccess === 'function' ? h(Switch, { useRemoteAccess }) : null
        return h(Page, { t, settings, quickSwitch })
      }

      const disposers = []
      disposers.push(
        ctx.slots.inject('sidebar.panellist', () =>
          ctx.slots.register(
            { name: 'sidebar.panellist', id: PANEL_ID, order: 20, label: () => t('entry.label') },
            Icon,
          ),
        ),
      )
      disposers.push(
        ctx.slots.inject('main', () =>
          ctx.slots.register({ name: 'main', key: PANEL_ID }, Panel),
        ),
      )
      ctx.effect(() => () => {
        for (const dispose of disposers.splice(0)) dispose()
      }, 'memory-viewer: panel registration')

      quick?.(ctx, t, control.set)

      // Settings ride optional services: a Host without them keeps the viewer
      // and simply offers no settings page.
      if (SettingsPage === null || typeof ctx.inject !== 'function') return
      ctx.inject(['slots', 'configForms', 'connection', 'remote', 'remote.credentials'], (child) => {
        const memory = createDraftMemory()
        child.effect(() => {
          /** @param {BeforeUnloadEvent} event */
          const warn = (event) => { if (memory.dirty()) { event.preventDefault(); event.returnValue = '' } }
          // Drafts belong to one connection; a reconnect may face another Host state.
          const release = child.connection.generation.subscribe(() => memory.clear())
          window.addEventListener('beforeunload', warn)
          return () => { release(); memory.clear(); window.removeEventListener('beforeunload', warn) }
        }, 'memory-viewer: settings drafts')

        /** @param {string} ref @param {string | null} value */
        const writeCredential = async (ref, value) => {
          const result = value === null ? await child.remote.credentials.unset(ref) : await child.remote.credentials.set(ref, value)
          if (!result?.ok) throw new Error('The credential was not saved.')
        }
        /** @type {import('./types/settings.js').CredentialWriter} */
        const credentials = { set: (ref, value) => writeCredential(ref, value), unset: (ref) => writeCredential(ref, null) }

        function Settings() {
          const generation = React.useSyncExternalStore(
            React.useCallback((/** @type {() => void} */ listener) => child.connection.generation.subscribe(listener), []),
            React.useCallback(() => child.connection.generation.getSnapshot(), []),
          )
          const current = React.useCallback(() => !!generation && child.connection.generation.getSnapshot() === generation, [generation])
          if (!generation || SettingsPage === null) return h('div', { className: 'hv-settings', role: 'status' }, h('p', null, t('settings.connecting')))
          return h(SettingsPage, {
            key: String(generation.id), t, forms: child.configForms, credentials, memory, current,
          })
        }

        const dispose = child.slots.inject('plugins.bundle.config', () =>
          child.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME }, Settings),
        )
        child.effect(() => {
          settings.set(() => {
            // Navigation follows the current peer's access and can disappear on reconnect.
            try {
              const navigation = child.get?.('pluginNavigation')
              if (typeof navigation?.openBundle !== 'function') return false
              navigation.openBundle(PACKAGE_NAME)
              return true
            } catch {
              return false
            }
          })
          return () => {
            settings.set(null)
            dispose()
          }
        }, 'memory-viewer: bundle settings')
      })
    },
  }
}
