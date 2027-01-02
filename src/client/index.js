import { ROUTES as API } from '../../shared/routes.js'
import { createDataHooks, createDetailCache } from './data.js'
import { createPanelPlugin } from './plugin.js'
import { createQuickControls } from './quick.js'
import { loadPrimitives, createFallbackUI } from './compatibility.js'
import { createSettingsPage } from './settings.js'

/** @typedef {import('./types/host.js').Translate} Translate */
/** @typedef {import('./types/host.js').Tone} Tone */
/** @typedef {import('react').ReactNode} ReactNode */
/** @typedef {import('react').RefObject<HTMLDivElement | null>} ScrollRef */
/** @typedef {import('./types/models.js').Memory} Memory */
/** @typedef {import('./types/models.js').Document} MemoryDocument */
/** @typedef {import('./types/models.js').PageNode} PageNode */
/** @typedef {import('./types/models.js').Page} Page */
/** @typedef {import('./types/models.js').Handoff} Handoff */
/** @typedef {import('./types/models.js').InstructionFile} InstructionFile */
/** @typedef {import('./types/models.js').InstructionSet} InstructionSet */

window.__ModuleLoader__.load({
  id: 'dsh-memory-viewer',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const { useState, useEffect, useCallback, useRef, useMemo, memo } = React

    /**
     * The host's shared UI primitives — the same module the built-in Plugins and
     * Schedule pages are drawn with, so this panel's controls, icons, tags and
     * markdown match them exactly.
     */
    const primitives = loadPrimitives(require)
    const fallback = createFallbackUI(React)
    if (primitives === null) return createPanelPlugin(React, fallback.Icon, fallback.Page)
    const P = primitives

    /** Rows per page for both list views. */
    const PAGE_SIZE = 25
    /** Typing pause before a search query reaches the server. */
    const SEARCH_DEBOUNCE_MS = 300
    /** localStorage key for the remembered bank. */
    const BANK_STORAGE_KEY = 'dsh-memory-viewer.bank'
    /** localStorage key for the configured default bank last seen by this browser. */
    const DEFAULT_BANK_STORAGE_KEY = 'dsh-memory-viewer.defaultBank'
    /** Source text longer than this is collapsed until asked for. */
    const SOURCE_PREVIEW_CHARS = 4000

    /** Tab ids in display order. */
    const TABS = ['memories', 'documents', 'pages', 'instructions']
    /** Tabs that read a Hindsight bank; the others work without one. */
    const BANK_TABS = new Set(['memories', 'documents', 'pages'])
    /** Shared empty array keeps row memoization stable while requests load.
     * @type {never[]}
     */
    const EMPTY_ITEMS = []

    /** @param {string} label */
    function tabLabel(label) {
      return h('span', { className: 'hv-tabLabel' },
        h('span', null, label),
        h('span', { 'aria-hidden': true, 'data-label': label }),
      )
    }

    // ------------------------------------------------------------------ api ---

    const { useApi, useDebounced, usePaging, usePageBounds } = createDataHooks(React)

    /** Scroll an element (if mounted) back to its top.
     * @param {ScrollRef} ref
     */
    function scrollTop(ref) {
      const element = ref.current
      if (element !== null && element !== undefined) element.scrollTop = 0
    }

    /** @param {string} key */
    function readStored(key) {
      try {
        const value = window.localStorage.getItem(key)
        return typeof value === 'string' && value !== '' ? value : null
      } catch {
        return null
      }
    }

    /** @param {string} key @param {string | null} value */
    function store(key, value) {
      try {
        if (value === null) window.localStorage.removeItem(key)
        else window.localStorage.setItem(key, value)
      } catch {
        // Storage may be unavailable; the selector still works.
      }
    }

    const readStoredBank = () => readStored(BANK_STORAGE_KEY)
    /** @param {string | null} value */
    const storeBank = (value) => store(BANK_STORAGE_KEY, value)

    // -------------------------------------------------------------- formats ---

    const dateFormats = new Map()
    /** @type {Intl.NumberFormat | null} */
    let numberFormat = null
    let cachedYear = 0
    let cachedYearStart = 0
    let cachedYearEnd = 0

    /** Current local calendar year, cached until the year boundary. */
    function currentYear() {
      const now = Date.now()
      if (now < cachedYearStart || now >= cachedYearEnd) {
        const current = new Date(now)
        cachedYear = current.getFullYear()
        cachedYearStart = new Date(cachedYear, 0, 1).getTime()
        cachedYearEnd = new Date(cachedYear + 1, 0, 1).getTime()
      }
      return cachedYear
    }

    /** A cached Intl formatter: constructing one per row is the slow part of toLocaleString.
     * @param {string} kind
     */
    function dateFormat(kind) {
      let format = dateFormats.get(kind)
      if (format === undefined) {
        /** @type {Intl.DateTimeFormatOptions} */
        const options =
          kind === 'full'
            ? { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }
            : kind === 'short'
              ? { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }
              : { year: 'numeric', month: 'short', day: 'numeric' }
        format = new Intl.DateTimeFormat(undefined, options)
        dateFormats.set(kind, format)
      }
      return format
    }

    /** @param {unknown} value */
    function parseTime(value) {
      if (typeof value !== 'string' || value === '') return null
      const date = new Date(value)
      return Number.isNaN(date.getTime()) ? null : date
    }

    /** Compact date-time for an already-parsed Date.
     * @param {Date} date
     */
    function formatShortDate(date) {
      return dateFormat(date.getFullYear() === currentYear() ? 'short' : 'date').format(date)
    }

    /** Full local date-time, or an em dash for a missing value.
     * @param {unknown} value
     */
    function formatTime(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const date = parseTime(value)
      return date === null ? value : dateFormat('full').format(date)
    }

    /** Compact date-time for list rows: the year only when it is not this one.
     * @param {unknown} value
     */
    function formatShortTime(value) {
      if (typeof value !== 'string' || value === '') return '—'
      const date = parseTime(value)
      return date === null ? value : formatShortDate(date)
    }

    /** Grouped integer, or an em dash.
     * @param {unknown} value
     */
    function formatCount(value) {
      if (typeof value !== 'number' || Number.isFinite(value) === false) return '—'
      numberFormat ??= new Intl.NumberFormat()
      return numberFormat.format(value)
    }

    /** A byte count in B, KB or MB.
     * @param {unknown} value
     */
    function formatBytes(value) {
      if (typeof value !== 'number' || Number.isFinite(value) === false) return '—'
      if (value < 1024) return `${value} B`
      if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`
      return `${(value / 1024 / 1024).toFixed(1)} MB`
    }

    /** A short type badge label through the locale dictionary.
     * @param {Translate} t
     * @param {string | null} type
     */
    function typeLabel(t, type) {
      if (typeof type !== 'string' || type === '') return null
      const key = `kind.${type}`
      const label = t(key)
      return label === key ? type : label
    }

    /** Tag tone per fact type, from the host's Tag palette.
     * @type {Record<string, Tone>}
     */
    const TYPE_TONE = { world: 'success', experience: 'info', observation: 'warning' }

    // ---------------------------------------------------------------- styles ---

    // Geometry, type scale and tokens follow the built-in Schedule and Plugins
    // pages: a 960px scrolling list column with its heading, an optional 47%
    // detail panel, 12px-radius rows, .5px hairlines and the host focus ring.


    // ---------------------------------------------------------------- icons ---

    /** Host glyph names by role, all from the primitives icon set.
     * @type {Record<string, Extract<keyof import('./types/host.js').Primitives, `Icon${string}`>>}
     */
    const GLYPHS = {
      refresh: 'IconRefreshOutlineRegular',
      prev: 'IconChevronLeftOutlineRegular',
      next: 'IconChevronRightOutlineRegular',
      close: 'IconCloseOutlineRegular',
      search: 'IconSearchOutlineRegular',
      folder: 'IconFolderCloseRegular',
      memory: 'IconDatabaseOutlineRegular',
      document: 'IconDeliverDocRegular',
      page: 'IconListPenOutlineRegular',
      settings: 'IconSettingsOutlineRegular',
    }

    /** One host glyph in currentColor.
     * @param {{name: string, size?: number, className?: string}} props
     */
    function Glyph({ name, size, className }) {
      const Component = P[GLYPHS[name]]
      return typeof Component === 'function' ? h(Component, { size: size ?? 16, className }) : null
    }

    /**
     * The Plugins page's 28px icon button: host tooltip below it, and while
     * `busy` the glyph becomes the host's ongoing dot and the button disables.
     * @param {{icon: string, label: string, onClick: () => void, disabled?: boolean, busy?: boolean}} props
     */
    function IconButton({ icon, label, onClick, disabled, busy }) {
      return h(
        P.Tooltip,
        { label, delayMs: 500, focusDelayMs: 500, side: 'bottom', portal: true, disabled: disabled || busy },
        h(
          P.Button,
          {
            type: 'button', variant: 'ghost', size: 'sm', className: 'hv-iconButton',
            'aria-label': label, 'aria-busy': busy === true ? true : undefined,
            onClick, disabled: disabled || busy,
          },
          busy ? h(P.StateDot, { state: 'ongoing', size: 18 }) : h(Glyph, { name: icon }),
        ),
      )
    }

    /**
     * A select in the host's form: the primitives Menu in check-selection mode,
     * anchored to a ghost button showing the current choice (as the plugin
     * market's source and sort pickers).
     * @param {{label: string, value: string, items: import('./types/host.js').MenuItem[], onChange: (id: string) => void, disabled?: boolean}} props
     */
    const Dropdown = memo(/** @param {{label: string, value: string, items: import('./types/host.js').MenuItem[], onChange: (id: string) => void, disabled?: boolean}} props */ function Dropdown({ label, value, items, onChange, disabled }) {
      const [open, setOpen] = useState(false)
      const current = items.find((item) => item.id === value)
      return h(P.Menu, {
        open,
        onClose: () => setOpen(false),
        portal: true,
        autoFocus: true,
        align: 'end',
        selectedId: value,
        items,
        onSelect: (id) => {
          setOpen(false)
          if (id !== value) onChange(id)
        },
        anchor: h(
          P.Tooltip,
          { label, delayMs: 500, focusDelayMs: 500, side: 'bottom', portal: true, disabled: disabled || open },
          h(
            P.Button,
            {
              variant: 'ghost',
              size: 'sm',
              className: 'hv-menuButton',
              disabled,
              'aria-label': label,
              'aria-haspopup': 'menu',
              'aria-expanded': open,
              onClick: () => setOpen((value) => !value),
            },
            h('span', null, current?.short ?? current?.label ?? value),
            h(P.IconChevronDownOutlineRegular, { size: 12, 'aria-hidden': true }),
          ),
        ),
      })
    })

    // ------------------------------------------------------------ fragments ---

    /** Whether a value is text worth a section: a string with something besides whitespace.
     * @param {unknown} value
     * @returns {value is string}
     */
    function hasText(value) {
      return typeof value === 'string' && value.trim() !== ''
    }

    /** Whether a value is a JSON object or array with at least one entry.
     * @param {unknown} value
     */
    function hasEntries(value) {
      return value !== null && typeof value === 'object' && Object.keys(value).length > 0
    }

    /** One tag for a fact type, in its tone.
     * @param {{type: string | null, t: Translate}} props
     */
    function TypeTag({ type, t }) {
      const label = typeLabel(t, type)
      if (label === null) return null
      return h(P.Tag, { tone: TYPE_TONE[type ?? ''] ?? 'neutral' }, label)
    }

    /** Metadata parts joined with the host's " · " separator; empty parts drop out.
     * @param {{parts: ReactNode[]}} props
     */
    function Meta({ parts }) {
      return h(
        'span',
        null,
        parts
          .filter((part) => part !== null && part !== undefined && part !== '' && part !== false)
          .map((part, index) => h('span', { key: index, className: 'hv-meta' }, part)),
      )
    }

    /** A compact timestamp with the full value on hover.
     * @param {{value: string | null | undefined}} props
     */
    function Time({ value }) {
      if (typeof value !== 'string' || value === '') return null
      const date = parseTime(value)
      if (date === null) return h('time', { dateTime: value, title: value }, value)
      return h('time', { dateTime: value, title: dateFormat('full').format(date) }, formatShortDate(date))
    }

    /** Tag list for a detail card.
     * @param {{values: string[], tone?: Tone}} props
     */
    function Chips({ values, tone }) {
      return h(
        'div',
        { className: 'hv-chips' },
        values.map((value) => h(P.Tag, { key: value, tone: tone ?? 'outline' }, value)),
      )
    }

    /** A titled card in the Schedule detail style; renders nothing for empty content.
     * @param {{title: string, rows?: boolean, children?: ReactNode}} props
     */
    function Card({ title, rows, children }) {
      if (children === null || children === undefined || children === false) return null
      return h(
        'section',
        { className: 'hv-card' },
        h('h3', { className: 'hv-cardTitle' }, title),
        h('div', { className: `hv-cardBody${rows === true ? ' hv-cardBody-rows' : ''}` }, children),
      )
    }

    /** Key/value rows inside a card, from ordered [key, value, mono?] triples.
     * @param {{title: string, pairs: [string, ReactNode, boolean?][]}} props
     */
    function KeyValues({ title, pairs }) {
      const rows = pairs.filter(([, value]) => value !== null && value !== undefined && value !== '' && value !== '—')
      if (rows.length === 0) return null
      return h(
        Card,
        { title, rows: true },
        rows.map(([key, value, mono]) =>
          h(
            'div',
            { key, className: 'hv-kvRow' },
            h('span', { className: 'hv-kvLabel' }, key),
            h('span', { className: `hv-kvValue${mono === true ? ' hv-kvValue-mono' : ''}` }, value),
          ),
        ),
      )
    }

    /** Pretty JSON for an object value inside a card, or nothing.
     * @param {{title: string, value: unknown}} props
     */
    function JsonCard({ title, value }) {
      const text = useMemo(() => (hasEntries(value) ? JSON.stringify(value, null, 2) : null), [value])
      if (text === null) return null
      // Keep a single selectable text node: JsonTree folds long values and observes each string.
      return h('section', { className: 'hv-card' },
        h('h3', { className: 'hv-cardTitle' }, title),
        h('pre', { className: 'hv-code', role: 'group', 'aria-label': title, tabIndex: 0 }, text))
    }

    const Pager = memo(/** @param {{total: number, offset: number, count: number, onOffset: (offset: number) => void, disabled: boolean, t: Translate}} props */ function Pager({ total, offset, count, onOffset, disabled, t }) {
      if (typeof total !== 'number' || (total <= PAGE_SIZE && offset === 0)) return null
      const from = count === 0 ? 0 : offset + 1
      const to = offset + count
      return h(
        'nav',
        { className: 'hv-pager' },
        h(IconButton, {
          icon: 'prev', label: t('page.prev'), disabled: disabled || offset <= 0,
          onClick: () => onOffset(Math.max(0, offset - PAGE_SIZE)),
        }),
        h('span', { 'aria-live': 'polite' }, t('page.range', { from: formatCount(from), to: formatCount(to), total: formatCount(total) })),
        h(IconButton, {
          icon: 'next', label: t('page.next'), disabled: disabled || offset + count >= total,
          onClick: () => onOffset(offset + PAGE_SIZE),
        }),
      )
    })

    /** A failure line with a retry action, as on the Plugins page.
     * @param {{message: string, onRetry?: () => void, onSettings?: (() => void) | null, t: Translate}} props
     */
    function Failure({ message, onRetry, onSettings, t }) {
      return h(
        'div',
        { className: 'hv-failure', role: 'alert' },
        h('span', null, t('state.error', { message })),
        onRetry === undefined
          ? null
          : h(P.Button, { variant: 'outline', size: 'sm', className: 'hv-outline', onClick: onRetry, icon: h(Glyph, { name: 'refresh', size: 14 }) }, t('action.retry')),
        onSettings ? h(P.Button, { variant: 'ghost', size: 'sm', onClick: onSettings }, t('action.openSettings')) : null,
      )
    }

    /** A centered empty state with the section glyph.
     * @param {{glyph: string, text: string, action?: ReactNode}} props
     */
    function Empty({ glyph, text, action }) {
      return h(
        'div',
        { className: 'hv-empty' },
        h('span', { className: 'hv-emptyGlyph' }, h(Glyph, { name: glyph, size: 24 })),
        h('p', null, text),
        action === undefined ? null : h('div', { className: 'hv-emptyAction' }, action),
      )
    }

    /** The search box in the Schedule style: host Input, search glyph, clear button.
     * @param {{value: string, onChange: (value: string) => void, placeholder: string, t: Translate}} props
     */
    function SearchField({ value, onChange, placeholder, t }) {
      return h(
        'div',
        { className: 'hv-searchField' },
        h(P.Input, {
          type: 'search',
          icon: h(Glyph, { name: 'search', size: 14 }),
          placeholder,
          'aria-label': placeholder,
          value,
          onChange: (event) => onChange(event.target.value),
        }),
        value === '' ? null : h(IconButton, { icon: 'close', label: t('action.clearSearch'), onClick: () => onChange('') }),
      )
    }

    /**
     * The list column body for one request: failure, empty, or rows, followed
     * by the pager. A first load renders nothing until it lands — the local
     * server answers in milliseconds, so a placeholder would only flash.
     * @param {{request: import('./data.js').Result, hasRows: boolean, empty: ReactNode, onRetry: () => void, pager?: ReactNode, children?: ReactNode, t: Translate}} props
     */
    function ListBody({ request, hasRows, empty, onRetry, pager, children, t }) {
      const rows = useMemo(() => hasRows ? h('div', { className: 'hv-rows' }, children) : null, [hasRows, children])
      return h(
        'div',
        { className: request.loading && hasRows ? 'hv-busy' : undefined, 'aria-busy': request.loading ? 'true' : 'false' },
        request.error === null ? null : h(Failure, { message: request.error, onRetry, t }),
        request.loading === false && request.error === null && hasRows === false ? empty : null,
        rows,
        pager,
      )
    }

    /**
     * One tab's page: the scrolling list column (shared heading on top) and,
     * while something is selected, the detail panel beside it.
     * @param {{header: ReactNode, listRef?: ScrollRef, detail: ReactNode, children?: ReactNode}} props
     */
    function SplitPage({ header, listRef, detail, children }) {
      return h(
        'div',
        { className: `hv-split${detail === null ? '' : ' hv-hasDetail'}` },
        h(
          'div',
          { className: 'hv-listPane' },
          h('div', { className: 'hv-pageScroll', ref: listRef }, h('div', { className: 'hv-pageContent' }, header, children)),
        ),
        detail,
      )
    }

    /** The detail panel: a 44px bar with its kind and a close button, then the scroll.
     * @param {{label: string, onClose: () => void, scrollRef: ScrollRef, children?: ReactNode, t: Translate}} props
     */
    function DetailPanel({ label, onClose, scrollRef, children, t }) {
      return h(
        'aside',
        { className: 'hv-detail', 'aria-label': label },
        h('div', { className: 'hv-detailBar' }, h('span', null, label), h(IconButton, { icon: 'close', label: t('action.close'), onClick: onClose })),
        h('div', { className: 'hv-detailScroll', ref: scrollRef }, children),
      )
    }

    /** The open detail owns its request so closing it releases the uncached response. */
    const DetailBody = memo(/** @param {import('./types/ui.js').DetailProps} props */ function DetailBody(props) {
      const { kind, bank, id, reload, cache, active, onBusy, render, t } = props
      const path = API[kind]
      const request = useApi(path, { bank, id }, { reload, cache, active })
      useBusyStatus(path, active, request.loading, onBusy)
      const onMissing = props.kind === 'memory' ? props.onMissing : undefined
      const missing = kind === 'memory' && request.status === 404
      // The list is a snapshot: retain may replace a memory before its detail is read.
      // Refresh only that list; bumping the shared reload would retry the retired ID.
      useEffect(() => { if (missing) onMissing?.() }, [missing, onMissing])
      if (missing) return h('p', { className: 'hv-notice', role: 'status' }, t('state.memoryUnavailable'))
      if (request.error !== null) return h(Failure, { message: request.error, t })
      if (request.current === false || request.data === null) return null
      return render(request.data)
    })

    /** Snap a scroll container back to its top whenever `dependency` changes.
     * @param {unknown} dependency
     */
    function useScrollReset(dependency) {
      const ref = useRef(/** @type {HTMLDivElement | null} */ (null))
      useEffect(() => {
        scrollTop(ref)
      }, [dependency])
      return ref
    }

    /** Apply a request object handed over from another tab exactly once.
     * @param {Handoff | null} request
     * @param {(request: Handoff) => void} apply
     */
    function useHandoff(request, apply) {
      const seen = useRef(request)
      useEffect(() => {
        if (request === null || request === undefined || request === seen.current) return
        seen.current = request
        apply(request)
      }, [request])
    }

    // --------------------------------------------------------------- detail ---

    /** Full memory detail, including provenance links. */
    const MemoryDetail = memo(/** @param {{memory: Memory, onOpenDocument: (id: string) => void, onOpenMemory: (id: string) => void, t: Translate}} props */ function MemoryDetail({ memory, onOpenDocument, onOpenMemory, t }) {
      const documentId = memory.documentId
      return h(
        'article',
        null,
        h(
          'div',
          { className: 'hv-detailMeta' },
          h(TypeTag, { type: memory.factType, t }),
          memory.state !== null && memory.state !== 'valid' ? h(P.Tag, { tone: 'danger' }, memory.state) : null,
          typeof memory.proofCount === 'number' && memory.proofCount > 1 ? h(P.Tag, { tone: 'neutral' }, `×${memory.proofCount}`) : null,
          h(Time, { value: memory.mentionedAt ?? memory.date }),
        ),
        h('p', { className: 'hv-prose' }, memory.text),
        h(Card, { title: t('detail.context') }, hasText(memory.context) ? h('p', { className: 'hv-prose' }, memory.context) : null),
        h(Card, { title: t('detail.invalidation') }, hasText(memory.invalidationReason) ? h('p', { className: 'hv-prose' }, memory.invalidationReason) : null),
        h(Card, { title: t('detail.entities') }, memory.entities.length === 0 ? null : h(Chips, { values: memory.entities, tone: 'neutral' })),
        h(Card, { title: t('detail.tags') }, memory.tags.length === 0 ? null : h(Chips, { values: memory.tags })),
        h(
          Card,
          { title: t('detail.document'), rows: true },
          documentId === null
            ? null
            : h(
                'div',
                { className: 'hv-kvRow' },
                h('span', { className: 'hv-kvValue hv-kvValue-mono', style: { textAlign: 'left' } }, documentId),
                h(
                  P.Button,
                  { variant: 'outline', size: 'sm', className: 'hv-outline', onClick: () => onOpenDocument(documentId), icon: h(Glyph, { name: 'document', size: 14 }) },
                  t('action.openDocument'),
                ),
              ),
        ),
        h(
          Card,
          { title: t('detail.sourceMemories') },
          memory.sourceMemories.length === 0
            ? memory.sourceMemoryIds.length === 0
              ? null
              : h(
                  'div',
                  { className: 'hv-sourceIds' },
                  memory.sourceMemoryIds.map((id) => h(P.Pill, { key: id, title: id, onClick: () => onOpenMemory(id) }, h('code', null, id.slice(0, 8)))),
                )
            : memory.sourceMemories.map((source) =>
                h(
                  'div',
                  { key: source.id, className: 'hv-source' },
                  h('div', { className: 'hv-detailMeta' }, h(TypeTag, { type: source.factType, t }), h(Time, { value: source.mentionedAt ?? source.date })),
                  h('p', { className: 'hv-prose' }, source.text),
                ),
              ),
        ),
        h(JsonCard, { title: t('detail.metadata'), value: memory.metadata }),
        h(KeyValues, {
          title: t('detail.details'),
          pairs: [
            [t('detail.state'), memory.state],
            [t('detail.mentioned'), memory.mentionedAt === null ? null : formatTime(memory.mentionedAt)],
            [
              t('detail.occurred'),
              memory.occurredStart === null && memory.occurredEnd === null ? null : `${formatTime(memory.occurredStart)} → ${formatTime(memory.occurredEnd)}`,
            ],
            [t('detail.consolidated'), memory.consolidatedAt === null ? null : formatTime(memory.consolidatedAt)],
            [t('detail.chunk'), memory.chunkId, true],
            [t('detail.id'), memory.id, true],
          ],
        }),
      )
    })

    // ---------------------------------------------------------- memories tab ---

    const MemoryRow = memo(/** @param {{item: Memory, selected: boolean, onOpen: (id: string) => void, t: Translate}} props */ function MemoryRow({ item, selected, onOpen, t }) {
      const tags = item.tags.length === 0 ? null : item.tags.length > 2 ? `${item.tags.slice(0, 2).join(', ')} +${item.tags.length - 2}` : item.tags.join(', ')
      return h(
        'button',
        {
          type: 'button',
          className: `hv-row${selected ? ' hv-rowSelected' : ''}`,
          'aria-current': selected ? 'true' : undefined,
          onClick: () => onOpen(item.id),
        },
        h(
          'span',
          { className: 'hv-rowContent' },
          h('span', { className: 'hv-rowText' }, item.text),
          h('span', { className: 'hv-rowSummary' }, h(TypeTag, { type: item.factType, t }), h(Meta, { parts: [h(Time, { value: item.mentionedAt ?? item.date }), hasText(item.context) ? item.context : null, tags] })),
        ),
      )
    })

    const TYPE_FILTERS = ['', 'world', 'experience', 'observation']

    /** The memories tab: search, filters, paged list, detail.
     * @param {import('./types/ui.js').MemoriesProps} props
     */
    function MemoriesTab({ header, bank, t, reload, cache, active, onBusy, openDocument, docRequest }) {
      const [query, setQuery] = useState('')
      const [stateFilter, setStateFilter] = useState('valid')
      const [type, setType] = useState('')
      const [docFilter, setDocFilter] = useState(() => (typeof docRequest?.id === 'string' && docRequest.id !== '' ? docRequest.id : null))
      const [selectedId, setSelectedId] = useState(/** @type {string | null} */ (null))
      const [retry, setRetry] = useState(0)
      const listRef = useRef(/** @type {HTMLDivElement | null} */ (null))
      const detailRef = useScrollReset(selectedId)

      // A document in the Documents tab may ask for its own memories: show them
      // unfiltered otherwise, as if the tab had just been opened.
      useHandoff(docRequest, (request) => {
        setDocFilter(request.id)
        setQuery('')
        setType('')
        setStateFilter('valid')
        setSelectedId(null)
        scrollTop(listRef)
      })

      // Clearing the box applies at once; typing waits for a pause.
      const trimmed = query.trim()
      const debounced = useDebounced(trimmed, SEARCH_DEBOUNCE_MS)
      const q = trimmed === '' ? '' : debounced
      const [offset, setOffset] = usePaging(`${q}\u0000${stateFilter}\u0000${type}\u0000${docFilter ?? ''}`)

      const list = useApi(
        API.memories,
        {
          bank,
          q,
          state: stateFilter === '' ? undefined : stateFilter,
          type: type === '' ? undefined : type,
          document_id: docFilter ?? undefined,
          limit: PAGE_SIZE,
          offset,
        },
        { reload: `${reload}.${retry}`, active },
      )
      usePageBounds(list, offset, setOffset, PAGE_SIZE)
      useBusyStatus(API.memories, active, list.loading, onBusy)

      const goTo = useCallback(
        (next) => {
          setOffset(next)
          scrollTop(listRef)
        },
        [setOffset],
      )
      const retryList = useCallback(() => setRetry((value) => value + 1), [])
      const close = useCallback(() => setSelectedId(null), [])
      const stateItems = useMemo(
        () => [
          { id: 'valid', label: t('state.valid') },
          { id: 'invalidated', label: t('state.invalidated') },
          { id: 'all', label: t('state.all') },
        ],
        [t],
      )
      const onStateChange = useCallback((/** @type {string} */ id) => setStateFilter(id === 'all' ? '' : id), [])
      const renderMemory = useCallback(
        (/** @type {Memory} */ memory) => h(MemoryDetail, { memory, onOpenDocument: openDocument, onOpenMemory: setSelectedId, t }),
        [openDocument, t],
      )

      /** @type {Memory[]} */
      const items = Array.isArray(list.data?.items) ? list.data.items : EMPTY_ITEMS
      const rowElements = useMemo(
        () => items.map((item) => h(MemoryRow, { key: item.id, item, selected: selectedId === item.id, onOpen: setSelectedId, t })),
        [items, selectedId, t],
      )
      const total = typeof list.data?.total === 'number' ? list.data.total : 0

      return h(
        SplitPage,
        {
          header,
          listRef,
          detail:
            selectedId === null
              ? null
              : h(
                  DetailPanel,
                  { label: t('bar.memory'), onClose: close, scrollRef: detailRef, t },
                  h(DetailBody, {
                    key: selectedId, kind: 'memory', bank, id: selectedId, reload, cache, active, onBusy, t,
                    onMissing: retryList,
                    render: renderMemory,
                  }),
                ),
        },
        h(SearchField, { value: query, onChange: setQuery, placeholder: t('search.memories'), t }),
        h(
          'div',
          { className: 'hv-filters' },
          h(
            'div',
            { className: 'hv-filterTabs', role: 'group', 'aria-label': t('filter.type') },
            TYPE_FILTERS.map((value) =>
              h(
                P.Pill,
                {
                  key: value,
                  active: type === value,
                  'aria-pressed': type === value,
                  onClick: () => setType(value),
                },
                value === '' ? t('type.any') : t(`type.${value}`),
              ),
            ),
          ),
          h(Dropdown, {
            label: t('filter.state'),
            value: stateFilter === '' ? 'all' : stateFilter,
            items: stateItems,
            onChange: onStateChange,
          }),
          docFilter === null
            ? null
            : h(
                P.Pill,
                { active: true, className: 'hv-docFilter', onClick: () => setDocFilter(null), title: `${t('filter.clearDocument')}: ${docFilter}`, 'aria-label': t('filter.clearDocument') },
                h('span', null, `${t('filter.document')} `, h('code', null, docFilter)),
                h(Glyph, { name: 'close', size: 12 }),
              ),
        ),
        h(
          ListBody,
          {
            request: list,
            hasRows: items.length > 0,
            empty: h(Empty, { glyph: 'memory', text: t('state.empty.memories') }),
            onRetry: retryList,
            pager: h(Pager, { total, offset, count: items.length, onOffset: goTo, disabled: list.loading, t }),
            t,
          },
          rowElements,
        ),
      )
    }

    // --------------------------------------------------------- documents tab ---

    /** One document detail: metadata, source text, and the memories it produced. */
    const DocumentDetail = memo(/** @param {{document: MemoryDocument, onViewMemories: (id: string) => void, t: Translate}} props */ function DocumentDetail({ document, onViewMemories, t }) {
      const [expanded, setExpanded] = useState(false)
      const sourceId = React.useId()
      const text = typeof document.originalText === 'string' ? document.originalText : null
      const long = text !== null && text.length > SOURCE_PREVIEW_CHARS
      const shown = text === null ? null : long && expanded === false ? `${text.slice(0, SOURCE_PREVIEW_CHARS)}…` : text
      const byType = document.nodesByFactType !== null && typeof document.nodesByFactType === 'object' ? Object.entries(document.nodesByFactType) : []
      return h(
        'article',
        null,
        h('h2', { className: 'hv-detailName hv-detailName-mono' }, document.id),
        h(
          'div',
          { className: 'hv-detailMeta' },
          h(Meta, { parts: [`${formatCount(document.memoryCount)} ${t('doc.memories')}`, document.updatedAt === null ? null : h(Time, { value: document.updatedAt })] }),
        ),
        document.tags.length === 0 ? null : h(Chips, { values: document.tags }),
        h(
          'div',
          { className: 'hv-actions' },
          h(
            P.Button,
            { variant: 'outline', size: 'sm', className: 'hv-outline', onClick: () => onViewMemories(document.id), icon: h(Glyph, { name: 'memory', size: 14 }) },
            t('action.memoriesOfDocument'),
          ),
        ),
        h(
          Card,
          { title: t('doc.nodesByType') },
          byType.length === 0
            ? null
            : h(
                'div',
                { className: 'hv-chips' },
                byType.map(([kind, count]) => h(P.Tag, { key: kind, tone: TYPE_TONE[kind] ?? 'neutral' }, `${typeLabel(t, kind) ?? kind} · ${formatCount(count)}`)),
              ),
        ),
        h(
          'section',
          { className: 'hv-card' },
          h('h3', { className: 'hv-cardTitle' }, t('doc.sourceText')),
          text === null
            ? h('div', { className: 'hv-cardBody' }, h('p', { className: 'hv-note' }, t('doc.sourceTextMissing')))
            : h(
                'div',
                null,
                h('pre', { id: sourceId, className: `hv-code${expanded ? ' hv-code-open' : ''}` }, shown),
                long
                  ? h(
                      P.Button,
                      {
                        type: 'button', variant: 'ghost', size: 'sm', className: 'hv-toggle',
                        'aria-expanded': expanded, 'aria-controls': sourceId, onClick: () => setExpanded((value) => !value),
                      },
                      expanded ? t('doc.showLess') : t('doc.showMore'),
                    )
                  : null,
              ),
        ),
        h(JsonCard, { title: t('detail.metadata'), value: document.metadata }),
        h(JsonCard, { title: t('doc.retainParams'), value: document.retainParams }),
        h(KeyValues, {
          title: t('detail.details'),
          pairs: [
            [t('doc.length'), formatCount(document.textLength)],
            [t('doc.updated'), formatTime(document.updatedAt)],
            [t('doc.created'), formatTime(document.createdAt)],
          ],
        }),
      )
    })

    const DocumentRow = memo(/** @param {{item: MemoryDocument, selected: boolean, onOpen: (id: string) => void, t: Translate}} props */ function DocumentRow({ item, selected, onOpen, t }) {
      return h(
        'button',
        {
          type: 'button',
          className: `hv-row${selected ? ' hv-rowSelected' : ''}`,
          'aria-current': selected ? 'true' : undefined,
          onClick: () => onOpen(item.id),
        },
        h('span', { className: 'hv-rowGlyph' }, h(Glyph, { name: 'document' })),
        h(
          'span',
          { className: 'hv-rowContent' },
          h('span', { className: 'hv-rowTitle hv-rowTitle-mono', title: item.id }, item.id),
          h(
            'span',
            { className: 'hv-rowSummary' },
            h(Meta, { parts: [`${formatCount(item.memoryCount)} ${t('stat.memories')}`, h(Time, { value: item.updatedAt }), item.tags.length === 0 ? null : item.tags.join(', ')] }),
          ),
        ),
      )
    })

    /** The documents tab: search, paged list, detail.
     * @param {import('./types/ui.js').DocumentsProps} props
     */
    function DocumentsTab({ header, bank, t, reload, cache, active, onBusy, openRequest, onViewMemories }) {
      const [query, setQuery] = useState('')
      const [selectedId, setSelectedId] = useState(() => (typeof openRequest?.id === 'string' && openRequest.id !== '' ? openRequest.id : null))
      const [retry, setRetry] = useState(0)
      const listRef = useRef(/** @type {HTMLDivElement | null} */ (null))
      const detailRef = useScrollReset(selectedId)

      useHandoff(openRequest, (request) => setSelectedId(request.id))

      const trimmed = query.trim()
      const debounced = useDebounced(trimmed, SEARCH_DEBOUNCE_MS)
      const q = trimmed === '' ? '' : debounced
      const [offset, setOffset] = usePaging(q)

      const list = useApi(API.documents, { bank, q, limit: PAGE_SIZE, offset }, { reload: `${reload}.${retry}`, active })
      usePageBounds(list, offset, setOffset, PAGE_SIZE)
      useBusyStatus(API.documents, active, list.loading, onBusy)

      const goTo = useCallback(
        (next) => {
          setOffset(next)
          scrollTop(listRef)
        },
        [setOffset],
      )
      const retryList = useCallback(() => setRetry((value) => value + 1), [])
      const close = useCallback(() => setSelectedId(null), [])
      const renderDocument = useCallback(
        (/** @type {MemoryDocument} */ document) => h(DocumentDetail, { document, onViewMemories, t }),
        [onViewMemories, t],
      )

      /** @type {MemoryDocument[]} */
      const items = Array.isArray(list.data?.items) ? list.data.items : EMPTY_ITEMS
      const rowElements = useMemo(
        () => items.map((item) => h(DocumentRow, { key: item.id, item, selected: selectedId === item.id, onOpen: setSelectedId, t })),
        [items, selectedId, t],
      )
      const total = typeof list.data?.total === 'number' ? list.data.total : 0

      return h(
        SplitPage,
        {
          header,
          listRef,
          detail:
            selectedId === null
              ? null
              : h(
                  DetailPanel,
                  { label: t('bar.document'), onClose: close, scrollRef: detailRef, t },
                  h(DetailBody, {
                    key: selectedId, kind: 'document', bank, id: selectedId, reload, cache, active, onBusy, t,
                    render: renderDocument,
                  }),
                ),
        },
        h(SearchField, { value: query, onChange: setQuery, placeholder: t('search.documents'), t }),
        h(
          ListBody,
          {
            request: list,
            hasRows: items.length > 0,
            empty: h(Empty, { glyph: 'document', text: t('state.empty.documents') }),
            onRetry: retryList,
            pager: h(Pager, { total, offset, count: items.length, onOffset: goTo, disabled: list.loading, t }),
            t,
          },
          rowElements,
        ),
      )
    }

    // ------------------------------------------------------------ pages tab ---

    /** Flatten the tree into ordered rows, keeping folder depth for indentation.
     * @param {PageNode[]} nodes
     * @param {number} depth
     * @param {{node: PageNode, depth: number}[]} out
     */
    function flattenTree(nodes, depth, out) {
      for (const node of nodes) {
        out.push({ node, depth })
        if (node.children.length > 0) flattenTree(node.children, depth + 1, out)
      }
      return out
    }

    const PageRow = memo(/** @param {{node: PageNode, depth: number, selected: boolean, onOpen: (id: string) => void, t: Translate}} props */ function PageRow({ node, depth, selected, onOpen, t }) {
      const indent = depth > 0 ? { marginLeft: `${depth * 16}px`, width: `calc(100% - ${depth * 16}px)` } : undefined
      if (node.kind === 'folder') {
        return h(
          'div',
          { className: 'hv-group', style: indent },
          h(Glyph, { name: 'folder' }),
          h('span', null, node.name),
          hasText(node.description) ? h('span', { className: 'hv-groupDesc', title: node.description }, node.description) : null,
        )
      }
      return h(
        'button',
        {
          type: 'button',
          className: `hv-row${selected ? ' hv-rowSelected' : ''}`,
          'aria-current': selected ? 'true' : undefined,
          style: indent,
          onClick: () => onOpen(node.id),
        },
        h('span', { className: 'hv-rowGlyph' }, h(Glyph, { name: 'page' })),
        h(
          'span',
          { className: 'hv-rowContent' },
          h('span', { className: 'hv-rowTitle', title: node.name }, node.name),
          h(
            'span',
            { className: 'hv-rowSummary' },
            node.isStale ? h(P.Tag, { tone: 'danger' }, t('pages.stale')) : null,
            h(Meta, { parts: [h(Time, { value: node.timestamp }), hasText(node.description) ? node.description : null] }),
          ),
        ),
      )
    })

    /** The host markdown renderer's labels through the locale dictionary.
     * @param {Translate} t
     */
    function useMarkdownLabels(t) {
      return useMemo(
        () => ({
          code: {
            copyLabel: t('md.copy'),
            copiedLabel: t('md.copied'),
            toolbarLabels: { codeLabel: t('md.code'), wrapLabel: t('md.wrap'), unwrapLabel: t('md.unwrap') },
          },
          footnotes: t('md.footnotes'),
        }),
        [t],
      )
    }

    /** One page, rendered with the host's markdown. */
    const PageDetail = memo(/** @param {{page: Page, t: Translate}} props */ function PageDetail({ page, t }) {
      const body = typeof page.body === 'string' && page.body.trim() !== '' ? page.body : null
      const labels = useMarkdownLabels(t)
      return h(
        'article',
        null,
        h('h2', { className: 'hv-detailName' }, page.name),
        h('div', { className: 'hv-detailMeta' }, h(Time, { value: page.timestamp })),
        hasText(page.description) ? h('p', { className: 'hv-lead' }, page.description) : null,
        page.tags.length === 0 ? null : h(Chips, { values: page.tags }),
        h(
          'div',
          { className: 'hv-card' },
          body === null ? h('p', { className: 'hv-note' }, t('state.empty.page')) : h('div', { className: 'hv-markdown' }, h(P.MarkdownText, { text: body, labels })),
        ),
      )
    })

    /** The pages tab: grouped tree, rendered page beside it.
     * @param {import('./types/ui.js').TabProps} props
     */
    function PagesTab({ header, bank, t, reload, cache, active, onBusy }) {
      const [selectedId, setSelectedId] = useState(/** @type {string | null} */ (null))
      const [retry, setRetry] = useState(0)
      const detailRef = useScrollReset(selectedId)

      const tree = useApi(API.pages, { bank }, { reload: `${reload}.${retry}`, active })
      useBusyStatus(API.pages, active, tree.loading, onBusy)

      const roots = tree.data?.roots
      // Unlike search results the tree is unpaged. Reuse unselected elements even when selection changes.
      const rows = useMemo(() => {
        if (!Array.isArray(roots)) return []
        return flattenTree(roots, 0, []).map(({ node, depth }) =>
          h(PageRow, { key: node.id, node, depth, selected: false, onOpen: setSelectedId, t }),
        )
      }, [roots, t])
      const rowElements = useMemo(
        () => rows.map((row) => selectedId === row.props.node.id ? h(PageRow, { ...row.props, key: row.key, selected: true }) : row),
        [rows, selectedId],
      )
      const retryTree = useCallback(() => setRetry((value) => value + 1), [])
      const close = useCallback(() => setSelectedId(null), [])
      const renderPage = useCallback((/** @type {Page} */ page) => h(PageDetail, { page, t }), [t])

      return h(
        SplitPage,
        {
          header,
          detail:
            selectedId === null
              ? null
              : h(
                  DetailPanel,
                  { label: t('bar.page'), onClose: close, scrollRef: detailRef, t },
                  h(DetailBody, {
                    key: selectedId, kind: 'page', bank, id: selectedId, reload, cache, active, onBusy, t,
                    render: renderPage,
                  }),
                ),
        },
        h(
          ListBody,
          {
            request: tree,
            hasRows: rows.length > 0,
            empty: h(Empty, {
              glyph: 'page',
              text: t('state.empty.pages'),
              action: h(P.Button, { variant: 'outline', size: 'sm', className: 'hv-outline', onClick: retryTree, icon: h(Glyph, { name: 'refresh', size: 14 }) }, t('action.refresh')),
            }),
            onRetry: retryTree,
            t,
          },
          rowElements,
        ),
      )
    }

    // ----------------------------------------------------- instructions tab ---

    /** Row and detail tags for a file the loader skips or folds.
     * @param {{file: InstructionFile, t: Translate}} props
     */
    function InstructionTags({ file, t }) {
      if (file.tooLarge) return h(P.Tag, { tone: 'danger' }, t('instructions.tooLarge'))
      if (file.duplicateOf !== null) return h(P.Tag, { tone: 'neutral' }, t('instructions.duplicate'))
      return null
    }

    const InstructionRow = memo(/** @param {{file: InstructionFile, selected: boolean, onOpen: (path: string) => void, t: Translate}} props */ function InstructionRow({ file, selected, onOpen, t }) {
      return h(
        'button',
        {
          type: 'button',
          className: `hv-row${selected ? ' hv-rowSelected' : ''}`,
          'aria-current': selected ? 'true' : undefined,
          onClick: () => onOpen(file.absolutePath),
        },
        h('span', { className: 'hv-rowGlyph' }, h(Glyph, { name: 'document' })),
        h(
          'span',
          { className: 'hv-rowContent' },
          h('span', { className: 'hv-rowTitle hv-rowTitle-mono', title: file.absolutePath }, file.displayPath),
          h('span', { className: 'hv-rowSummary' }, h(InstructionTags, { file, t }), h(Meta, { parts: [formatBytes(file.size), h(Time, { value: file.modifiedAt })] })),
        ),
      )
    })

    /** One instruction file: rendered markdown or its source, with where it comes from. */
    const InstructionDetail = memo(/** @param {{file: InstructionFile, t: Translate}} props */ function InstructionDetail({ file, t }) {
      const [view, setView] = useState('rendered')
      const labels = useMarkdownLabels(t)
      const content = typeof file.content === 'string' && file.content.trim() !== '' ? file.content : null
      const prefix = React.useId()
      let body
      if (file.tooLarge || content === null) {
        body = h('div', { className: 'hv-card' }, h('p', { className: 'hv-note' },
          t(file.tooLarge ? 'instructions.tooLargeNote' : 'state.empty.instruction')))
      } else {
        /** @type {[import('./types/host.js').TabItem, import('./types/host.js').TabItem]} */
        const items = [
          { value: 'rendered', label: tabLabel(t('instructions.rendered')), id: `${prefix}-rendered`, panelId: `${prefix}-markdown` },
          { value: 'source', label: tabLabel(t('instructions.source')), id: `${prefix}-source`, panelId: `${prefix}-text` },
        ]
        body = h(React.Fragment, null,
          h(P.SegmentedTabs, { items, value: view, onChange: setView, label: t('instructions.view'), className: 'hv-views' }),
          items.map(({ value, id, panelId }) => h('div', {
            key: value, id: panelId, role: 'tabpanel', 'aria-labelledby': id, hidden: view !== value, tabIndex: 0, className: 'hv-card',
          }, view !== value ? null : value === 'source'
            ? h('pre', { className: 'hv-code hv-code-open' }, content)
            : h('div', { className: 'hv-markdown' }, h(P.MarkdownText, { text: content, labels })))),
        )
      }
      return h(
        'article',
        null,
        h('h2', { className: 'hv-detailName hv-detailName-mono' }, file.displayPath),
        h('div', { className: 'hv-detailMeta' }, h(InstructionTags, { file, t }), h(Meta, { parts: [formatBytes(file.size), h(Time, { value: file.modifiedAt })] })),
        file.duplicateOf === null ? null : h('p', { className: 'hv-lead' }, t('instructions.duplicateOf', { path: file.duplicateOf })),
        body,
        h(KeyValues, {
          title: t('detail.details'),
          pairs: [
            [t('detail.path'), file.absolutePath, true],
            [t('detail.size'), formatBytes(file.size)],
            [t('detail.modified'), formatTime(file.modifiedAt)],
          ],
        }),
      )
    })

    /** The last segment of a path, for a compact directory label.
     * @param {string} path
     */
    function baseName(path) {
      const parts = path.split(/[\\/]/).filter((part) => part !== '')
      return parts.at(-1) ?? path
    }

    /**
     * The instructions tab: the AGENTS.md chain a session in the chosen working
     * directory loads, user-global files first, then the project from its root
     * down; the selected file renders beside it. The Viewer owns the request,
     * because the heading's directory picker and summary read it too.
     * @param {import('./types/ui.js').TabProps & {request: import('./data.js').Result, onRetry: () => void}} props
     */
    function InstructionsTab({ header, t, active, onBusy, request, onRetry }) {
      const [selectedPath, setSelectedPath] = useState(/** @type {string | null} */ (null))
      const detailRef = useScrollReset(selectedPath)
      useBusyStatus(API.instructions, active, request.loading, onBusy)
      const close = useCallback(() => setSelectedPath(null), [])

      /** @type {InstructionSet | null} */
      const data = request.data
      const rawFiles = data?.files
      const { files, userFiles, projectFiles } = useMemo(() => {
        const list = Array.isArray(rawFiles) ? rawFiles : EMPTY_ITEMS
        return {
          files: list,
          userFiles: list.filter((file) => file.scope === 'user'),
          projectFiles: list.filter((file) => file.scope === 'project'),
        }
      }, [rawFiles])
      const selected = useMemo(
        () => (selectedPath === null ? null : files.find((file) => file.absolutePath === selectedPath) ?? null),
        [files, selectedPath],
      )
      const projectRoot = typeof data?.projectRoot === 'string' ? data.projectRoot : null
      const rowElements = useMemo(() => {
        if (files.length === 0) return null
        /** @param {InstructionFile} file */
        const row = (file) => h(InstructionRow, { key: file.absolutePath, file, selected: selectedPath === file.absolutePath, onOpen: setSelectedPath, t })
        return [
          userFiles.length === 0
            ? null
            : h('div', { key: 'user', className: 'hv-group' }, h(Glyph, { name: 'folder' }), h('span', null, t('instructions.group.user'))),
          userFiles.map(row),
          projectFiles.length === 0
            ? null
            : h(
                'div',
                { key: 'project', className: 'hv-group' },
                h(Glyph, { name: 'folder' }),
                h('span', null, t('instructions.group.project')),
                projectRoot !== null ? h('span', { className: 'hv-groupDesc', title: projectRoot }, projectRoot) : null,
              ),
          projectFiles.map(row),
        ]
      }, [files.length, userFiles, projectFiles, projectRoot, selectedPath, t])

      return h(
        SplitPage,
        {
          header,
          detail:
            selected === null
              ? null
              : h(DetailPanel, { label: t('bar.instruction'), onClose: close, scrollRef: detailRef, t }, h(InstructionDetail, { key: selected.absolutePath, file: selected, t })),
        },
        h(
          ListBody,
          {
            request,
            hasRows: files.length > 0,
            empty: h(Empty, { glyph: 'document', text: t('state.empty.instructions') }),
            onRetry,
            t,
          },
          rowElements,
        ),
      )
    }

    // ------------------------------------------------------------------ root ---

    /** Minimum time a manual refresh shows as ongoing, as on the Plugins page. */
    const REFRESH_INDICATOR_MIN_MS = 400

    /** @param {string} path
     * @param {boolean} active
     * @param {boolean} busy
     * @param {(path: string, busy: boolean) => void} onBusy
     */
    function useBusyStatus(path, active, busy, onBusy) {
      useEffect(() => {
        onBusy(path, active && busy)
        return () => onBusy(path, false)
      }, [path, active, busy, onBusy])
    }

    /**
     * Whether a manual refresh is still in flight: true from the click (a new
     * `reload` token) until its reads settle, held for at least
     * REFRESH_INDICATOR_MIN_MS so a fast refresh still registers.
     *
     * Child request busy states live in a ref while no manual refresh is active,
     * so routine list/detail fetches never force Viewer (and its sibling tabs) to
     * re-render.
     * @param {number} reload
     * @param {boolean} bankBusy
     */
    function useRefreshStatus(reload, bankBusy) {
      const [startedAt, setStartedAt] = useState(/** @type {number | null} */ (null))
      const [childBusy, setChildBusy] = useState(false)
      const busyPaths = useRef(/** @type {Set<string> | null} */ (null))
      if (busyPaths.current === null) busyPaths.current = new Set()
      const startedAtRef = useRef(startedAt)
      startedAtRef.current = startedAt
      const first = useRef(reload)

      useEffect(() => {
        if (reload !== first.current) {
          const now = Date.now()
          startedAtRef.current = now
          setStartedAt(now)
          setChildBusy((busyPaths.current?.size ?? 0) > 0)
        }
      }, [reload])

      const onBusy = useCallback((/** @type {string} */ path, /** @type {boolean} */ busy) => {
        const paths = busyPaths.current
        if (paths === null) return
        const changed = busy ? !paths.has(path) : paths.has(path)
        if (!changed) return
        if (busy) paths.add(path)
        else paths.delete(path)
        if (startedAtRef.current !== null) setChildBusy(paths.size > 0)
      }, [])

      const busy = bankBusy || childBusy
      useEffect(() => {
        if (startedAt === null || busy) return undefined
        const timer = setTimeout(() => {
          startedAtRef.current = null
          setStartedAt(null)
        }, Math.max(0, REFRESH_INDICATOR_MIN_MS - (Date.now() - startedAt)))
        return () => clearTimeout(timer)
      }, [startedAt, busy])

      return { refreshing: startedAt !== null, onBusy }
    }

    /**
     * The heading every tab page scrolls with: title, counters, bank, refresh,
     * sections. A plain div, not <header>: skins animate `header:has([role=tablist])`
     * as the chat workspace header, and each tab page mounts its own heading.
     */
    const PageHeader = memo(/** @param {import('./types/ui.js').HeaderProps} props */ function PageHeader({ bank, bankItems, stats, lastWriteAt, loaded, refreshing, errors, tab, onTab, onBank, onRefresh, onSettings, showSettingsPath, instructions, onDirectory, t, panelPrefix, quickSwitch }) {
      const tabListId = React.useId()
      const tabItems = useMemo(() => {
        /** @param {string} id */
        const tabItem = (id) => ({ value: id, label: tabLabel(t(`tab.${id}`)), id: `${tabListId}-${id}`, panelId: `${panelPrefix}-${id}` })
        return /** @type {[import('./types/host.js').TabItem, ...import('./types/host.js').TabItem[]]} */ ([tabItem(TABS[0]), ...TABS.slice(1).map(tabItem)])
      }, [tabListId, panelPrefix, t])
      const menuItems = useMemo(
        () => bankItems.length === 0 && bank !== null ? [{ id: bank, label: bank }] : bankItems,
        [bankItems, bank],
      )
      const lastWrite = stats?.last_memory_write_at ?? lastWriteAt
      const bankTab = BANK_TABS.has(tab)

      function bankIntro() {
        return [
          h('span', { key: 'nodes', className: 'hv-stat' }, h('b', null, formatCount(stats?.total_nodes)), ` ${t('stat.memories')}`),
          h('span', { key: 'documents', className: 'hv-stat' }, h('b', null, formatCount(stats?.total_documents)), ` ${t('stat.documents')}`),
          h('span', { key: 'observations', className: 'hv-stat' }, h('b', null, formatCount(stats?.total_observations)), ` ${t('stat.observations')}`),
          h('span', { key: 'write', className: 'hv-stat', title: formatTime(lastWrite) }, `${t('stat.lastWrite')} `, h('b', null, formatShortTime(lastWrite))),
          typeof stats?.pending_operations === 'number' && stats.pending_operations > 0
            ? h('span', { key: 'pending', className: 'hv-stat hv-stat-warn' }, `${t('stat.pending')} `, h('b', null, formatCount(stats.pending_operations)))
            : null,
        ]
      }

      function instructionsIntro() {
        const fileCount = instructions?.fileCount ?? null
        const loadedBytes = instructions?.loadedBytes ?? null
        const project = instructions?.projectRoot ?? null
        return [
          h('span', { key: 'files', className: 'hv-stat' }, h('b', null, formatCount(fileCount)), ` ${t(fileCount === 1 ? 'stat.file' : 'stat.files')}`),
          h('span', { key: 'loaded', className: 'hv-stat' }, `${t('stat.loaded')} `, h('b', null, loadedBytes === null ? '—' : formatBytes(loadedBytes))),
          instructions === null
            ? null
            : project === null
              ? h('span', { key: 'project', className: 'hv-stat' }, t('instructions.userOnly'))
              : h('span', { key: 'project', className: 'hv-stat', title: project }, `${t('stat.project')} `, h('b', null, baseName(project))),
        ]
      }
      const rawDirectories = instructions?.directories
      const directoryItems = useMemo(() => {
        const directories = rawDirectories ?? []
        return directories.length > 0
          ? directories.map((entry) => ({
              id: entry.cwd,
              label: entry.displayPath,
              short: baseName(entry.displayPath),
            }))
          : [{ id: '', label: t('instructions.noSession') }]
      }, [rawDirectories, t])
      // Both kinds of tab fill the same intro line and toolbar slot, so the
      // sections below never move when switching between them.
      const intro = bankTab ? bankIntro() : instructionsIntro()
      return h(
        'div',
        null,
        h(
          'div',
          { className: 'hv-pageHeading', 'data-window-drag': true },
          h(
            'div',
            { className: 'hv-heading' },
            h('h1', { className: 'hv-pageTitle' }, t('title')),
            h('p', { className: 'hv-stats' }, intro),
          ),
          h(
            'div',
            { className: 'hv-toolbar' },
            bankTab
              ? h(Dropdown, { label: t('label.bank'), value: bank ?? '', items: menuItems, onChange: onBank, disabled: bankItems.length === 0 })
              : h(Dropdown, {
                  label: t('label.directory'),
                  value: instructions?.cwd ?? '',
                  items: directoryItems,
                  onChange: onDirectory,
                  disabled: (rawDirectories?.length ?? 0) === 0,
                }),
            h(IconButton, { icon: 'refresh', label: t('action.refresh'), onClick: onRefresh, disabled: bankTab && !loaded, busy: refreshing }),
            onSettings && P.IconSettingsOutlineRegular ? h(IconButton, { icon: 'settings', label: t('action.settings'), onClick: onSettings }) : null,
          ),
        ),
        showSettingsPath ? h('div', { className: 'hv-notice', role: 'status' }, t('settings.path')) : null,
        (bankTab ? errors : []).map((message) => h('div', { key: message, className: 'hv-notice hv-notice-error', role: 'alert' }, t('state.error', { message }))),
        h(
          'div',
          { className: 'hv-sectionRow' },
          h(P.SegmentedTabs, {
            className: 'hv-sections',
            label: t('label.sections'),
            value: tab,
            onChange: onTab,
            items: tabItems,
          }),
          quickSwitch,
        ),
      )
    })

    /**
     * Keep hidden tabs mounted (preserving filters, selection and scroll) while
     * skipping re-renders for panes that remain inactive across Viewer updates.
     */
    const KeepAliveTab = memo(
      /** @param {{active: boolean, children?: ReactNode}} props */
      function KeepAliveTab({ children }) {
        return children ?? null
      },
      (previous, next) => previous.active === false && next.active === false,
    )

    /** The panel page: one kept-alive page per visited tab, sharing a heading.
     * @param {{t: Translate, settings: {get(): (() => boolean) | null, subscribe(listener: () => void): () => void}, quickSwitch: ReactNode}} props
     */
    function Viewer({ t: hostT, settings, quickSwitch }) {
      // Host `locale.bind()` returns a stable function across language switches.
      // Derive a lightweight locale key so memoized labels/headers invalidate
      // immediately when the active language changes without extra renders otherwise.
      const localeKey = `${hostT('title')}\0${hostT('tab.memories')}\0${hostT('state.valid')}`
      const t = useMemo(
        () => /** @type {Translate} */ ((key, params) => hostT(key, params)),
        [hostT, localeKey],
      )
      const navigate = React.useSyncExternalStore(settings.subscribe, settings.get)
      const [showSettingsPath, setShowSettingsPath] = useState(false)
      const openSettings = useMemo(() => navigate && (() => {
        if (navigate()) setShowSettingsPath(false)
        else setShowSettingsPath(visible => !visible)
      }), [navigate])
      const panelPrefix = React.useId()
      const [bank, setBank] = useState(readStoredBank)
      // Tabs mount on first visit and then stay mounted (hidden), so switching
      // back keeps filters, selection, page and scroll position. Keeping tab
      // and visited in one state ensures chooseBank always reads the committed tab.
      const [nav, setNav] = useState(() => ({
        tab: 'memories',
        visited: /** @type {Record<string, boolean>} */ ({ memories: true }),
      }))
      const { tab, visited } = nav
      const [reload, setReload] = useState(0)
      const [docRequest, setDocRequest] = useState(/** @type {Handoff | null} */ (null))
      const [memoryRequest, setMemoryRequest] = useState(/** @type {Handoff | null} */ (null))
      const cacheRef = useRef(/** @type {ReturnType<typeof createDetailCache> | null} */ (null))
      if (cacheRef.current === null) cacheRef.current = createDetailCache()
      const cache = cacheRef.current

      const [directory, setDirectory] = useState(/** @type {string | null} */ (null))
      const [instructionsRetry, setInstructionsRetry] = useState(0)
      const instructions = useApi(
        API.instructions,
        visited.instructions === true ? { cwd: directory ?? undefined } : null,
        { reload: `${reload}.${instructionsRetry}`, active: tab === 'instructions' },
      )
      const retryInstructions = useCallback(() => setInstructionsRetry((value) => value + 1), [])

      const bankTab = BANK_TABS.has(tab)
      const banksRequest = useApi(API.banks, { limit: 100 }, { reload, active: bankTab })
      const overview = useApi(API.overview, bank === null ? null : { bank }, { reload, active: bankTab })
      const bankBusy = bankTab && (banksRequest.loading || overview.loading)
      const { refreshing, onBusy } = useRefreshStatus(reload, bankBusy)
      /** @type {import('./types/models.js').Bank[] | null} */
      const banks = Array.isArray(banksRequest.data?.banks) ? banksRequest.data.banks : null

      const showTab = useCallback((id) => {
        setNav((current) =>
          current.tab === id && current.visited[id] === true
            ? current
            : { tab: id, visited: current.visited[id] === true ? current.visited : { ...current.visited, [id]: true } },
        )
      }, [])

      const chooseBank = useCallback((value) => {
        setBank(value)
        setDocRequest(null)
        setMemoryRequest(null)
        // Bank tabs remount for the new bank; the instructions tab does not depend on it.
        setNav((current) => ({
          tab: current.tab,
          visited: { [current.tab]: true, ...(current.visited.instructions === true ? { instructions: true } : {}) },
        }))
        storeBank(value)
      }, [])

      const currentBankEntry = useMemo(
        () => (bank === null || banks === null ? null : banks.find((entry) => entry.bank_id === bank) ?? null),
        [banks, bank],
      )

      // The remembered bank is used optimistically so the first lists load in
      // parallel with the bank list; fall back once the list proves it gone.
      // A default changed in settings since this browser last saw it wins once
      // over the remembered choice.
      useEffect(() => {
        if (banks === null) return
        const preferred = banksRequest.data?.defaultBank
        if (typeof preferred === 'string' && preferred !== '') {
          const seen = readStored(DEFAULT_BANK_STORAGE_KEY)
          if (seen !== preferred) {
            store(DEFAULT_BANK_STORAGE_KEY, preferred)
            if (seen !== null && preferred !== bank && banks.some((entry) => entry.bank_id === preferred)) {
              chooseBank(preferred)
              return
            }
          }
        }
        if (currentBankEntry !== null) return
        const next = banks.find((entry) => entry.bank_id === preferred)?.bank_id ?? banks[0]?.bank_id ?? null
        if (next === bank) return
        chooseBank(next)
      }, [banks, bank, currentBankEntry, banksRequest.data?.defaultBank, chooseBank])

      const refresh = useCallback(() => {
        cache.clear()
        setReload((value) => value + 1)
      }, [cache])

      const openDocument = useCallback(
        (id) => {
          setDocRequest({ id, bank })
          showTab('documents')
        },
        [showTab, bank],
      )

      const viewMemoriesOfDocument = useCallback(
        (id) => {
          setMemoryRequest({ id, bank })
          showTab('memories')
        },
        [showTab, bank],
      )

      // Counters belong to one bank: never show the previous bank's numbers.
      const overviewData = overview.data !== null && overview.data?.bank === bank ? overview.data : null
      const bankKnown = bank !== null && (banks === null || currentBankEntry !== null)
      const lastWriteAt = currentBankEntry?.last_write_at ?? null
      const loaded = banksRequest.data !== null || banksRequest.error !== null
      const errors = useMemo(
        () => [bank === null ? null : banksRequest.error, overview.error].filter((message) => message !== null),
        [bank, banksRequest.error, overview.error],
      )

      const headerInstructions = useMemo(() => {
        const data = instructions.data
        if (data === null) return null
        const files = Array.isArray(data.files) ? data.files : null
        let loadedBytes = null
        if (files !== null) {
          loadedBytes = 0
          for (const file of files) {
            if (file.duplicateOf === null && file.tooLarge === false) loadedBytes += file.size
          }
        }
        return {
          cwd: data.cwd ?? null,
          projectRoot: data.projectRoot ?? null,
          directories: data.directories,
          fileCount: files === null ? null : files.length,
          loadedBytes,
        }
      }, [instructions.data])

      // Each visited pane has its own header but consumes the same bank snapshot.
      const bankItems = useMemo(
        () => (banks ?? []).map(({ bank_id, fact_count }) => ({ id: bank_id, label: `${bank_id} (${formatCount(fact_count)})`, short: bank_id })),
        [banks],
      )
      const header = useMemo(
        () => {
          const props = {
            panelPrefix,
            bank,
            bankItems,
            stats: overviewData?.stats ?? null,
            lastWriteAt,
            loaded,
            refreshing,
            errors,
            tab,
            onTab: showTab,
            onBank: chooseBank,
            onRefresh: refresh,
            onSettings: openSettings,
            showSettingsPath,
            instructions: headerInstructions,
            onDirectory: setDirectory,
            t,
          }
          // Keep the write control and its subscriptions out of hidden panes.
          return {
            active: h(PageHeader, { ...props, quickSwitch }),
            inactive: h(PageHeader, { ...props, quickSwitch: null }),
          }
        },
        [panelPrefix, quickSwitch, bank, bankItems, overviewData, lastWriteAt, loaded, refreshing, errors, tab, showTab, chooseBank, refresh, openSettings, showSettingsPath, headerInstructions, t],
      )

      const renderTab = (id) => {
        const active = tab === id
        const shared = { header: active ? header.active : header.inactive, bank, t, reload, cache, active, onBusy }
        if (id === 'memories') return h(MemoriesTab, { ...shared, openDocument, docRequest: memoryRequest?.bank === bank ? memoryRequest : null })
        if (id === 'documents') return h(DocumentsTab, { ...shared, openRequest: docRequest?.bank === bank ? docRequest : null, onViewMemories: viewMemoriesOfDocument })
        if (id === 'instructions') return h(InstructionsTab, { ...shared, request: instructions, onRetry: retryInstructions })
        return h(PagesTab, shared)
      }

      /** @param {string} id */
      const ready = (id) => bankKnown || BANK_TABS.has(id) === false
      /** @type {ReactNode[]} */
      const panes = TABS.map((id) =>
        visited[id] === true && ready(id)
          ? h(
              'div',
              {
                key: BANK_TABS.has(id) ? `${id}:${bank}` : id,
                id: `${panelPrefix}-${id}`,
                role: 'tabpanel',
                'aria-label': t(`tab.${id}`),
                'aria-hidden': tab === id ? undefined : true,
                'data-active': tab === id,
                className: `hv-pane${tab === id ? '' : ' hv-pane-off'}`,
              },
              h(KeepAliveTab, { active: tab === id }, renderTab(id)),
            )
          : null,
      )
      if (ready(tab) === false) {
        const body =
          banksRequest.error !== null && bank === null
            ? h(Failure, { message: banksRequest.error, onRetry: refresh, onSettings: openSettings, t })
            : banks !== null && banks.length === 0
              ? h(Empty, { glyph: 'memory', text: t('state.noBanks') })
              : null
        panes.push(h('div', { key: 'unavailable', className: 'hv-pane' }, h(SplitPage, { header: header.active, detail: null }, body)))
      }

      return h('div', { className: 'hv-root' }, panes)
    }

    /**
     * The sidebar icon. Like the built-in Plugins and Schedule rows it renders
     * the host's own glyph at the requested size and inherits the row's color,
     * so selection is shown by the row background alone. If the host glyph is
     * missing, the local SVG inherits the same currentColor.
     * @param {import('./types/host.js').IconProps} props
     */
    function PanelIcon({ size }) {
      return h(P.IconDatabaseOutlineRegular ?? fallback.Icon, { size: typeof size === 'number' && size > 0 ? size : 16 })
    }

    const quick = P.Switch && createQuickControls(React, require, P.Switch, PanelIcon, useApi)
    return createPanelPlugin(React, PanelIcon, Viewer, createSettingsPage(React, P), quick)
  },
})
