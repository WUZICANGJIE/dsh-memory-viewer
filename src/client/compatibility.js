/** @typedef {import('./types/host.js').Primitives} Primitives */

/** React function/class components and its memo/forwardRef wrappers are valid.
 * @param {unknown} value
 */
function isComponent(value) {
  return typeof value === 'function' || (value !== null && typeof value === 'object' && '$$typeof' in value &&
    (value.$$typeof === Symbol.for('react.memo') || value.$$typeof === Symbol.for('react.forward_ref')))
}

/** Validate the required exports before mounting any Host-dependent component.
 * @param {unknown} value
 * @returns {value is Primitives}
 */
function hasPrimitives(value) {
  if (value === null || typeof value !== 'object') return false
  const required = ['Button', 'Input', 'Tag', 'Pill', 'Tooltip', 'Menu', 'SegmentedTabs', 'StateDot', 'MarkdownText', 'IconChevronDownOutlineRegular']
  return required.every((key) => isComponent(Reflect.get(value, key))) &&
    (Reflect.get(value, 'IconDatabaseOutlineRegular') === undefined || isComponent(Reflect.get(value, 'IconDatabaseOutlineRegular')))
}

/** @param {import('./types/host.js').HostRequire} resolve */
export function loadPrimitives(resolve) {
  try {
    const value = resolve('@deepseek-ai/dsh-client-ui-primitives')
    return hasPrimitives(value) ? value : null
  } catch {
    return null
  }
}

/** Native-only fallback: registration and rendering must not need primitives.
 * @param {typeof import('react')} React
 */
export function createFallbackUI(React) {
  const h = React.createElement
  /** @param {import('./types/host.js').IconProps} props */
  function Icon({ size }) {
    const edge = typeof size === 'number' && size > 0 ? size : 16
    return h('svg', { width: edge, height: edge, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('ellipse', { cx: 12, cy: 5, rx: 8, ry: 3 }),
      h('path', { d: 'M4 5v14c0 1.66 3.58 3 8 3s8-1.34 8-3V5M4 12c0 1.66 3.58 3 8 3s8-1.34 8-3' }))
  }
  /** @param {{t: import('./types/host.js').Translate}} props */
  function Page({ t }) {
    return h('div', { className: 'hv-root' }, h('div', { className: 'hv-pane' },
      h('div', { className: 'hv-pageScroll' }, h('div', { className: 'hv-pageContent' },
        h('div', { className: 'hv-pageHeading' }, h('h1', { className: 'hv-pageTitle' }, t('title'))),
        h('p', { className: 'hv-notice hv-notice-error', role: 'alert' }, t('state.incompatibleHost'))))))
  }
  return { Icon, Page }
}
