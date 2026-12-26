import { EN, ZH } from './locale.js'
import { createDraftMemory } from './settings.js'
import CSS from './styles.css'

/** @typedef {import('./types/host.js').Translate} Translate */
/** @typedef {() => void} OpenSettings */
/**
 * @typedef {{t: Translate, forms: import('./types/host.js').SettingsServices['configForms'],
 *   credentials: import('./types/settings.js').CredentialWriter | null, memory: import('./types/settings.js').DraftMemory | null,
 *   surface: string, current?: () => boolean, onBack?: () => void, standalone?: boolean}} SettingsPageProps
 */

const NS = 'dsh-memory-viewer'
const PANEL_ID = 'memory-viewer'
const SETTINGS_PANEL_ID = 'memory-viewer-settings'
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
      ctx.inject(['slots', 'configForms', 'connection', 'remote', 'remote.credentials', 'layout'], (child) => {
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

        /** @param {{standalone?: boolean, surface?: string}} props */
        function Settings({ standalone = false, surface = 'native' }) {
          const generation = React.useSyncExternalStore(
            React.useCallback((/** @type {() => void} */ listener) => child.connection.generation.subscribe(listener), []),
            React.useCallback(() => child.connection.generation.getSnapshot(), []),
          )
          const current = React.useCallback(() => !!generation && child.connection.generation.getSnapshot() === generation, [generation])
          if (!generation || SettingsPage === null) return h('div', { className: 'hv-settings', role: 'status' }, h('p', null, t('settings.connecting')))
          return h(SettingsPage, {
            key: String(generation.id), t, forms: child.configForms, credentials, memory, surface, current, standalone,
            onBack: standalone ? () => child.layout.selectPanel(PANEL_ID) : undefined,
          })
        }

        const registrations = [
          child.slots.inject('main', () => child.slots.register({ name: 'main', key: SETTINGS_PANEL_ID }, () => h(Settings, { standalone: true, surface: 'panel' }))),
          child.slots.inject('settings.section', () => child.slots.register({ name: 'settings.section', id: PANEL_ID, order: 80, label: () => t('settings.sectionLabel') }, () => h(Settings, { surface: 'native' }))),
          child.slots.inject('settings.section.icon', () => child.slots.register({ name: 'settings.section.icon', id: PANEL_ID }, Icon)),
          child.slots.inject('plugins.bundle.config', () => child.slots.register({ name: 'plugins.bundle.config', key: PACKAGE_NAME }, () => h(Settings, { surface: 'plugins' }))),
        ]
        child.effect(() => {
          settings.set(() => child.layout.selectPanel(SETTINGS_PANEL_ID))
          return () => {
            settings.set(null)
            for (const dispose of registrations.splice(0)) dispose()
          }
        }, 'memory-viewer: settings pages')
      })
    },
  }
}
