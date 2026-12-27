import type { ComponentType, ExoticComponent, ReactNode, ButtonHTMLAttributes, InputHTMLAttributes } from 'react'

/** The subset of the Host UI contract consumed by this plugin. */
export type UIComponent<P> = ComponentType<P> | ExoticComponent<P>
export type IconProps = { size?: number; className?: string; 'aria-hidden'?: boolean }
export type Icon = UIComponent<IconProps>
export type Tone = 'outline' | 'solid' | 'neutral' | 'quiet' | 'success' | 'info' | 'warning' | 'danger'
export type Translate = (key: string, params?: Record<string, string | number>) => string
export type MenuItem = { id: string; label: string; short?: string }
export type TabItem = { value: string; label: ReactNode; id: string; panelId: string }
export interface Primitives {
  Switch?: UIComponent<{ checked: boolean; onChange: (next: boolean) => void; label: string; disabled: boolean; title: string }>
  Button: UIComponent<ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'ghost' | 'outline' | 'primary' | 'toolbar'; size?: 'md' | 'sm'; icon?: ReactNode }>
  Input: UIComponent<InputHTMLAttributes<HTMLInputElement> & { icon?: ReactNode }>
  Tag: UIComponent<{ tone?: Tone; className?: string; children?: ReactNode }>
  Pill: UIComponent<ButtonHTMLAttributes<HTMLButtonElement> & { active?: boolean }>
  Tooltip: UIComponent<{ label: string; delayMs?: number; focusDelayMs?: number; side?: 'bottom' | 'top' | 'left' | 'right'; portal?: boolean; disabled?: boolean; children?: ReactNode }>
  Menu: UIComponent<{ open: boolean; onClose: () => void; portal?: boolean; autoFocus?: boolean; align?: 'start' | 'end'; selectedId?: string; items: MenuItem[]; onSelect: (id: string) => void; anchor: ReactNode }>
  SegmentedTabs: UIComponent<{ items: [TabItem, ...TabItem[]]; value: string; onChange: (value: string) => void; label: string; className?: string; size?: 'sm' | 'md' }>
  StateDot: UIComponent<{ state: 'ongoing' | 'done' | 'error' | 'warning' | 'idle'; size?: number }>
  MarkdownText: UIComponent<{ text: string; labels: { code: { copyLabel: string; copiedLabel: string; toolbarLabels: { codeLabel: string; wrapLabel: string; unwrapLabel: string } }; footnotes: string } }>
  Modal?: UIComponent<{ open: boolean; onClose: () => void; title: string; description?: string; closeLabel?: string; className?: string; footer?: ReactNode; children?: ReactNode }>
  IconChevronDownOutlineRegular: Icon
  IconDatabaseOutlineRegular?: Icon
  IconRefreshOutlineRegular?: Icon
  IconChevronLeftOutlineRegular?: Icon
  IconChevronRightOutlineRegular?: Icon
  IconCloseOutlineRegular?: Icon
  IconSearchOutlineRegular?: Icon
  IconFolderCloseRegular?: Icon
  IconDeliverDocRegular?: Icon
  IconListPenOutlineRegular?: Icon
  IconWarningOutlineRegular?: Icon
  IconSettingsOutlineRegular?: Icon
}
export interface HostRequire {
  (name: 'react'): typeof import('react')
  (name: 'react-dom'): { createPortal: CreatePortal }
  (name: '@deepseek-ai/dsh-client-ui-primitives'): unknown
}
export type Dispose = () => void
/** A connection generation: replaced on every reconnect, null while disconnected. */
export type Generation = { id: string | number } | null | undefined
export interface SettingsServices {
  configForms: { get(namespace: string): import('./settings.js').ConfigForm }
  connection: { generation: { getSnapshot(): Generation; subscribe(listener: () => void): Dispose } }
  remote: { credentials: { set(ref: string, value: string): Promise<{ ok: boolean }>; unset(ref: string): Promise<{ ok: boolean }> } }
}
export type CreatePortal = (children: ReactNode, target: Element) => ReactNode
export type PanelSwitch = UIComponent<{ useRemoteAccess: (action: string) => boolean }>
type RemoteResult<T> = { ok: true; value: T } | { ok: false }
export interface PluginManager {
  listBundles(options: { names: string[] }): Promise<RemoteResult<{
    name: string; enabled: boolean; availability: string; readOnlyReason?: string; error?: unknown
    rows: { moduleName: string; entryId?: string }[]
  }[]>>
  listPlugins(): Promise<RemoteResult<{ moduleName: string; entryId: string; enabled: boolean; fiberPhase: string | null }[]>>
  setBundleEnabled(name: string, enabled: boolean): Promise<RemoteResult<{ application: string }>>
}
export interface QuickServices {
  connection: SettingsServices['connection']
  remote: { pluginManager: PluginManager; $on(event: 'plugin-manager/changed', listener: () => void): Dispose }
  remoteAccess: { whenAccess(action: string, callback: () => Dispose): Dispose }
}
export interface ClientContext {
  get?(name: 'pluginNavigation'): { openBundle(packageName: string): void } | undefined
  effect(callback: () => Dispose | void, label?: string): void
  locale: {
    register(namespace: string, dictionaries: Record<string, Record<string, string>>): Dispose
    bind(namespace: string): Translate
  }
  slots: {
    inject(name: string, callback: () => Dispose): Dispose
    register(registration: { name: string; id?: string; key?: string; order?: number; label?: () => string }, component: UIComponent<any>): Dispose
  }
  /** Optional services: the callback runs once they are all available. */
  inject?(services: ['slots', 'connection', 'remote', 'remote.pluginManager', 'remoteAccess'], callback: (child: ClientContext & QuickServices) => void): void
  inject?(services: string[], callback: (child: ClientContext & SettingsServices) => void): void
}
export interface ClientPlugin { inject: string[]; apply(ctx: ClientContext): void }
declare global {
  interface Window {
    __ModuleLoader__: { load(definition: { id: string; factory(require: HostRequire): ClientPlugin }): void }
  }
}
