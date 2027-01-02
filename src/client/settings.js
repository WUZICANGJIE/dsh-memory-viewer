import { ROUTES } from '../../shared/routes.js'
import { api } from './data.js'

/** @typedef {import('./types/host.js').Translate} Translate */
/** @typedef {import('./types/host.js').Primitives} Primitives */
/** @typedef {import('./types/settings.js').SettingsDraft} SettingsDraft */
/** @typedef {import('./types/settings.js').SettingsInfo} SettingsInfo */
/** @typedef {import('./types/settings.js').CheckResult} CheckResult */
/** @typedef {import('./types/settings.js').ConfigForm} ConfigForm */
/** @typedef {import('./types/settings.js').DraftMemory} DraftMemory */
/** @typedef {import('./types/settings.js').CredentialWriter} CredentialWriter */
/** @typedef {{base: SettingsDraft, draft: SettingsDraft, revision: number | undefined, token: string}} EditorState */

/** Credential reference used when the row names none (matches the Host). */
const DEFAULT_TOKEN_REF = 'HINDSIGHT_API_TOKEN'
/** @type {(keyof SettingsDraft)[]} */
const FIELDS = ['apiUrl', 'apiTokenEnv', 'bankId']

/** The editable fields of one accepted form value.
 * @param {unknown} value
 * @returns {SettingsDraft}
 */
function settingsValue(value) {
  /** @param {string} field */
  const text = (field) => {
    const raw = value !== null && typeof value === 'object' ? Reflect.get(value, field) : undefined
    return typeof raw === 'string' ? raw : ''
  }
  return { apiUrl: text('apiUrl'), apiTokenEnv: text('apiTokenEnv') || DEFAULT_TOKEN_REF, bankId: text('bankId') }
}

/** @param {SettingsDraft} a @param {SettingsDraft} b */
const changedFields = (a, b) => FIELDS.filter((field) => a[field] !== b[field])

/** A draft as it would be written: trimmed, without trailing URL slashes.
 * @param {SettingsDraft} draft
 * @returns {SettingsDraft}
 */
function normalizeDraft(draft) {
  return { apiUrl: draft.apiUrl.trim().replace(/\/+$/, ''), apiTokenEnv: draft.apiTokenEnv.trim() || DEFAULT_TOKEN_REF, bankId: draft.bankId.trim() }
}

/** Empty means "follow the environment and coding-agent.json". Paths are allowed for a proxied server.
 * @param {string} text
 */
function validUrl(text) {
  if (text === '') return true
  if (/[\s\\]/.test(text)) return false
  try {
    const url = new URL(text)
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.username === '' && url.password === '' && url.search === '' && url.hash === ''
  } catch {
    return false
  }
}
/** @param {string} text */
const validRef = (text) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(text)
/** Bank ids become one path segment upstream; the Host rejects dot segments too.
 * @param {string} text
 */
const validBank = (text) => text === '' || (text !== '.' && text !== '..' && text.length <= 256 && !/[\u0000-\u001f\u007f]/.test(text))
/** One token that can travel in an HTTP header: visible Latin-1 only (no spaces or
 * control characters), and not a pasted `NAME=value` assignment.
 * @param {string} text
 */
const validToken = (text) => text === '' || (/^[\u0021-\u007e\u0080-\u00ff]{1,8192}$/.test(text) && !/^[A-Za-z_][A-Za-z0-9_]*=/.test(text))

/**
 * Field operations for the changed fields. An emptied field (or the default
 * reference) is unset so the profile stays clean, unless a composition layer
 * supplies a value: unset restores that value, so the empty value (or default
 * reference) is written explicitly instead.
 * @param {SettingsDraft} base
 * @param {SettingsDraft} next
 * @param {unknown} [inherited] - the form snapshot's composition layer.
 */
function settingsOps(base, next, inherited) {
  /** @param {string} field */
  const lower = (field) => {
    const raw = inherited !== null && typeof inherited === 'object' ? Reflect.get(inherited, field) : undefined
    return typeof raw === 'string' ? raw : ''
  }
  return changedFields(base, next).map((field) => {
    const value = next[field]
    const fallback = field === 'apiTokenEnv' ? DEFAULT_TOKEN_REF : ''
    if (value !== fallback) return { op: /** @type {const} */ ('set'), path: [field], value }
    const shadowed = field === 'apiTokenEnv' ? lower(field) !== '' && lower(field) !== DEFAULT_TOKEN_REF : lower(field) !== ''
    return shadowed ? { op: /** @type {const} */ ('set'), path: [field], value } : { op: /** @type {const} */ ('unset'), path: [field] }
  })
}

/** @param {EditorState} editor */
const isDirty = (editor) => changedFields(editor.base, editor.draft).length > 0 || editor.token !== ''

/**
 * Unsubmitted drafts, tokens included, live only in this page's memory: never
 * in storage. Drafts are keyed by the Host namespace.
 *
 * Writes (settings saves and token removals) run one at a time per namespace,
 * in the order they were requested: `exclusive` reserves a place in the queue
 * synchronously, so editors waiting on the same write cannot resume together.
 * `clear` drops drafts only. The queue outlives a reconnect, because a
 * credential write already sent keeps going and must still finish first.
 * @returns {DraftMemory}
 */
export function createDraftMemory() {
  /** @type {Map<string, any>} */
  const entries = new Map()
  /** @type {Map<string, Promise<void>>} */
  const queues = new Map()
  /** Writes started per namespace: a test result is stale once another one starts. */
  /** @type {Map<string, number>} */
  const started = new Map()
  return {
    get: (key) => entries.get(key),
    set: (key, value) => { entries.set(key, value) },
    delete: (key) => { entries.delete(key) },
    clear: () => { entries.clear() },
    dirty: () => entries.size > 0,
    pending: (namespace) => queues.get(namespace),
    started: (namespace) => started.get(namespace) ?? 0,
    exclusive(namespace, task) {
      const previous = queues.get(namespace) ?? Promise.resolve()
      const run = previous.then(() => {
        started.set(namespace, (started.get(namespace) ?? 0) + 1)
        return task()
      })
      /** @type {Promise<void>} */
      const tail = run.then(() => {}, () => {})
      queues.set(namespace, tail)
      tail.then(() => { if (queues.get(namespace) === tail) queues.delete(namespace) })
      return run
    },
  }
}

/** Wait up to `ms`, resolving immediately and clearing the timer if `signal` aborts.
 * @param {number} ms
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 */
function waitMs(ms, signal) {
  if (signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(undefined) }
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(undefined) }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * Wait (briefly) until the Host serves the values just written, so the test
 * probes the new connection.
 * @param {SettingsDraft} expected
 * @param {() => boolean} active
 * @param {AbortSignal} [signal]
 * @returns {Promise<SettingsInfo | null>} the Host's description once it serves them, else null.
 */
async function settledInfo(expected, active, signal) {
  for (let attempt = 0; attempt < 15 && active() && !signal?.aborted; attempt++) {
    try {
      const info = /** @type {SettingsInfo} */ (await api(ROUTES.settings, undefined, signal))
      if (changedFields(settingsValue(info.values), expected).length === 0) return info
    } catch {
      // Keep waiting; a timeout is reported as "not applied yet".
    }
    if (attempt === 14 || !active() || signal?.aborted) break
    await waitMs(200, signal)
  }
  return null
}

/**
 * The settings page, drawn with the host primitives in the layout of the
 * built-in plugin forms: flat groups, one primary "Save and test" action.
 * @param {typeof import('react')} React
 * @param {Primitives} P
 */
export function createSettingsPage(React, P) {
  const h = React.createElement
  const { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, useId, useCallback } = React

  /**
   * @param {{t: Translate, info: SettingsInfo, form: ConfigForm, credentials: CredentialWriter | null,
   *   memory: DraftMemory | null, namespace: string, current: () => boolean,
   *   reloadInfo: (next?: SettingsInfo, signal?: AbortSignal) => Promise<SettingsInfo | null>}} props
   */
  function Editor({ t, info, form, credentials, memory, namespace, current, reloadInfo }) {
    // The Host form is a class instance: keep its methods bound.
    const subscribe = useCallback((/** @type {() => void} */ listener) => form.subscribe(listener), [form])
    const getSnapshot = useCallback(() => form.getSnapshot(), [form])
    const snapshot = useSyncExternalStore(subscribe, getSnapshot)
    // Values and their revision must come from the same accepted snapshot.
    const [restored] = useState(() => /** @type {EditorState | undefined} */ (memory?.get(namespace)))
    const [editor, setEditor] = useState(/** @returns {EditorState} */ () => {
      if (restored) return restored
      const initial = settingsValue(snapshot.value)
      return { base: initial, draft: initial, revision: snapshot.revision, token: '' }
    })
    const editorRef = useRef(editor)
    const alive = useRef(true)
    const abortRef = useRef(/** @type {AbortController | null} */ (null))
    if (abortRef.current === null) abortRef.current = new AbortController()
    const locked = useRef(false)
    const section = useRef(/** @type {HTMLElement | null} */ (null))
    const advanced = useRef(/** @type {HTMLDetailsElement | null} */ (null))
    const prefix = useId()
    const [busy, setBusy] = useState('')
    const [errors, setErrors] = useState(/** @type {Record<string, string | undefined>} */ ({}))
    const [notice, setNotice] = useState(restored ? 'restored' : '')
    const [confirm, setConfirm] = useState('')
    // The credential a removal was confirmed for; a different one is never removed.
    const removeTarget = useRef('')
    const [result, setResult] = useState(/** @type {{config?: boolean, token?: 'saved' | 'failed' | 'removed', check?: CheckResult | 'testing' | 'failed'} | null} */ (null))
    const [banks, setBanks] = useState(/** @type {string[]} */ ([]))
    const active = () => alive.current && current()

    /**
     * Every change reaches the draft memory at once, so the unload guard sees it
     * and a save finishing after the page closed records its outcome there.
     * @param {EditorState} value
     */
    const update = (value) => {
      editorRef.current = value
      if (memory !== null && current()) {
        if (isDirty(value)) memory.set(namespace, value)
        else memory.delete(namespace)
      }
      if (alive.current) setEditor(value)
    }
    /** @param {Partial<EditorState>} values @param {string} [key] */
    const edit = (values, key) => {
      update({ ...editorRef.current, ...values })
      setNotice('')
      setResult(null)
      if (key) setErrors((previous) => ({ ...previous, [key]: undefined }))
    }
    useLayoutEffect(() => {
      alive.current = true
      if (abortRef.current === null || abortRef.current.signal.aborted) abortRef.current = new AbortController()
      return () => {
        alive.current = false
        abortRef.current?.abort()
      }
    }, [])

    const dirty = isDirty(editor)
    const writable = snapshot.status === 'ready' && snapshot.writable
    const conflict = snapshot.status === 'ready' && snapshot.revision !== editor.revision && dirty && busy === ''

    // An untouched editor follows changes made elsewhere.
    useEffect(() => {
      if (dirty || busy !== '' || snapshot.status !== 'ready' || snapshot.revision === editorRef.current.revision) return
      const value = settingsValue(snapshot.value)
      update({ base: value, draft: value, revision: snapshot.revision, token: '' })
      reloadInfo(undefined, abortRef.current?.signal)
    }, [snapshot, dirty, busy])

    const reset = () => {
      const next = form.getSnapshot()
      const value = settingsValue(next.value)
      update({ base: value, draft: value, revision: next.revision, token: '' })
      setErrors({}); setNotice(''); setResult(null); setConfirm('')
    }
    /** Keep the fields this draft changed on top of the latest saved values. */
    const rebase = () => {
      const next = form.getSnapshot()
      const base = settingsValue(next.value)
      const previous = editorRef.current
      const draft = { ...base }
      for (const field of changedFields(previous.base, previous.draft)) draft[field] = previous.draft[field]
      // A token typed for one credential reference must not be stored under another.
      const refChanged = base.apiTokenEnv !== previous.base.apiTokenEnv
      update({ base, draft, revision: next.revision, token: refChanged ? '' : previous.token })
      setNotice(refChanged && previous.token !== '' ? 'refChanged' : ''); setErrors({}); setResult(null)
    }

    /**
     * Probe the connection the Host serves now.
     * @param {(outcome: CheckResult) => boolean} [fresh] - false when the result no longer describes what was saved.
     */
    const check = async (fresh) => {
      setBusy('test')
      setResult((previous) => ({ ...previous, check: 'testing' }))
      try {
        const outcome = /** @type {CheckResult} */ (await api(ROUTES.check, undefined, abortRef.current?.signal))
        if (!active()) return
        if (fresh && !fresh(outcome)) {
          setResult((previous) => ({ ...previous, check: undefined }))
          setNotice('superseded')
          return
        }
        if (outcome.ok && Array.isArray(outcome.banks)) setBanks(outcome.banks)
        setResult((previous) => ({ ...previous, check: outcome }))
      } catch {
        if (active()) setResult((previous) => ({ ...previous, check: 'failed' }))
      }
    }

    async function testConnection() {
      if (locked.current || !active() || isDirty(editorRef.current)) return
      locked.current = true; setNotice(''); setResult(null)
      try { await check() } finally { locked.current = false; if (active()) setBusy('') }
    }

    /**
     * Run a write in this namespace's queue, after every write requested before it.
     * @template T
     * @param {() => Promise<T>} task
     * @returns {Promise<T>}
     */
    const exclusive = (task) => (memory === null ? task() : memory.exclusive(namespace, task))

    /** @param {import('react').FormEvent} event */
    async function save(event) {
      event.preventDefault()
      if (locked.current || !active()) return
      // A token of spaces is no token: drop it rather than leave a phantom draft.
      if (editorRef.current.token !== '' && editorRef.current.token.trim() === '') update({ ...editorRef.current, token: '' })
      if (!isDirty(editorRef.current)) return testConnection()
      if (!writable) return
      const draft = normalizeDraft(editorRef.current.draft)
      const typed = editorRef.current.token.trim()
      /** @type {Record<string, string>} */
      const invalid = {}
      if (!validUrl(draft.apiUrl)) invalid.apiUrl = 'settings.invalidUrl'
      if (!validRef(draft.apiTokenEnv)) invalid.apiTokenEnv = 'settings.invalidRef'
      if (!validBank(draft.bankId)) invalid.bankId = 'settings.invalidBank'
      if (!validToken(typed)) invalid.token = 'settings.invalidToken'
      else if (typed !== '' && credentials === null) invalid.token = 'settings.tokenUnavailable'
      const keys = Object.keys(invalid)
      if (keys.length > 0) {
        setErrors(invalid)
        if (invalid.apiTokenEnv && advanced.current) advanced.current.open = true
        requestAnimationFrame(() => {
          const target = section.current?.querySelector(`[data-field="${keys[0]}"]`)
          if (target instanceof HTMLElement) target.focus()
        })
        return
      }
      // Inputs are disabled from here on, so the draft cannot change while queued.
      locked.current = true; setBusy('save'); setNotice(''); setResult(null); setErrors({})
      let committed = false
      /** @type {SettingsDraft | null} */
      let saved = null
      /** The write count when this save finished; a later write makes its test stale. */
      let mark = 0
      try {
        const written = await exclusive(async () => {
          // Never dispatch a write queued under an earlier connection.
          if (!current()) return false
          const previous = editorRef.current
          if (form.getSnapshot().revision !== previous.revision) { if (alive.current) setNotice('conflict'); return false }
          const next = normalizeDraft(previous.draft)
          const token = previous.token.trim()
          const ops = settingsOps(previous.base, next, form.getSnapshot().base)
          if (ops.length > 0) {
            const accepted = await form.mutate(ops, previous.revision)
            if (!current()) return false
            if (!accepted) {
              if (alive.current) setNotice(form.getSnapshot().revision !== previous.revision ? 'conflict' : 'refused')
              return false
            }
            committed = true
            if (alive.current) setResult({ config: true })
            const acceptedSnapshot = form.getSnapshot()
            const value = settingsValue(acceptedSnapshot.value)
            // A concurrent write landed in between: keep the draft, show the difference.
            if (changedFields(value, next).length > 0) {
              if (alive.current) setNotice('conflict')
              return false
            }
            update({ ...editorRef.current, base: value, draft: value, revision: acceptedSnapshot.revision })
          } else {
            update({ ...editorRef.current, draft: next })
          }
          if (token !== '' && credentials !== null) {
            // Never store a token under a reference changed by another editor meanwhile.
            if (settingsValue(form.getSnapshot().value).apiTokenEnv !== next.apiTokenEnv) {
              if (alive.current) setNotice('conflict')
              return false
            }
            try {
              await credentials.set(next.apiTokenEnv, token)
            } catch {
              if (current() && alive.current) setResult((r) => ({ ...r, token: 'failed' }))
              return false
            }
            if (!current()) return false
            update({ ...editorRef.current, token: '' })
            if (alive.current) setResult((r) => ({ ...r, token: 'saved' }))
          }
          saved = next
          mark = memory?.started(namespace) ?? 0
          return true
        })
        // The writes are done and out of the queue; the test only reads.
        if (!written || saved === null) return
        const signal = abortRef.current?.signal
        const served = await settledInfo(saved, active, signal)
        if (!active()) return
        if (served === null) { setNotice('notApplied'); return }
        // Only reuse `served` if no other editor started a write or token removal meanwhile.
        const uncontested = (memory?.started(namespace) ?? 0) === mark
        await reloadInfo(uncontested ? served : undefined, signal)
        if (!active()) return
        // Report only a test of this save: same served connection, no write since.
        await check((outcome) => (memory?.started(namespace) ?? 0) === mark &&
          outcome.apiUrl === served.effective.apiUrl && outcome.bankId === served.effective.bankId)
      } catch {
        if (current() && alive.current) {
          if (!committed) setNotice('failed')
          else setResult((r) => ({ ...r, check: 'failed' }))
        }
      } finally {
        locked.current = false
        if (active()) setBusy('')
      }
    }

    async function removeToken() {
      setConfirm('')
      const ref = removeTarget.current
      removeTarget.current = ''
      if (locked.current || !active() || credentials === null || ref === '') return
      locked.current = true; setBusy('remove'); setNotice(''); setResult(null)
      try {
        const removed = await exclusive(async () => {
          if (!current()) return false
          // The saved reference changed while the dialog was open or the removal waited: ask again.
          if (editorRef.current.base.apiTokenEnv !== ref || settingsValue(form.getSnapshot().value).apiTokenEnv !== ref) {
            if (alive.current) setNotice('removeChanged')
            return false
          }
          await credentials.unset(ref)
          return true
        })
        if (!removed || !active()) return
        setResult({ token: 'removed' })
        await reloadInfo(undefined, abortRef.current?.signal)
      } catch {
        if (active()) setNotice('removeFailed')
      } finally {
        locked.current = false
        if (active()) setBusy('')
      }
    }

    /** @param {string} label @param {() => void} onClick @param {Record<string, unknown>} [props] */
    const button = (label, onClick, props = {}) => h(P.Button, { type: 'button', variant: 'ghost', disabled: busy !== '', onClick, ...props }, label)
    /** @param {string} name @param {string} label @param {import('react').ReactNode} control @param {import('react').ReactNode} [status] @param {import('react').ReactNode} [help] */
    const field = (name, label, control, status, help) => h('div', { className: 'hv-settings-field' },
      h('div', { className: 'hv-settings-fieldHeading' }, h('label', { htmlFor: `${prefix}-${name}` }, label), status),
      control,
      help ? h('p', { id: `${prefix}-${name}-help` }, help) : null,
      errors[name] ? h('p', { id: `${prefix}-${name}-error`, className: 'hv-settings-error', role: 'alert' }, t(/** @type {string} */ (errors[name]))) : null)
    /** @param {string} name @param {boolean} [help] */
    const attrs = (name, help) => ({
      id: `${prefix}-${name}`, 'data-field': name, 'aria-invalid': errors[name] ? true : undefined,
      'aria-describedby': [errors[name] && `${prefix}-${name}-error`, name === 'token' && `${prefix}-token-status`, help && `${prefix}-${name}-help`].filter(Boolean).join(' ') || undefined,
    })
    /** @param {'apiUrl' | 'apiTokenEnv' | 'bankId'} name @param {Record<string, unknown>} props */
    const input = (name, props) => h(P.Input, {
      ...attrs(name, name !== 'apiUrl'), className: 'hv-settings-input', value: editor.draft[name], disabled: busy !== '' || !writable, spellCheck: false,
      onChange: (/** @type {import('react').ChangeEvent<HTMLInputElement>} */ event) => edit({ draft: { ...editorRef.current.draft, [name]: event.target.value } }, name),
      ...props,
    })

    /** @param {'apiUrl' | 'bankId'} name */
    const fallbackHelp = (name) => {
      const { source, value } = info.fallback[name]
      return t('settings.help.follow', { field: t(`settings.field.${name}`), value, source: t(`settings.source.${source}`) })
    }
    const sources = info.effective.sources
    const tokenSource = sources.apiToken === 'credential' && sources.apiTokenDetail !== null && sources.apiTokenDetail !== 'file' ? 'credentialEnv' : sources.apiToken
    const refEdited = normalizeDraft(editor.draft).apiTokenEnv !== editor.base.apiTokenEnv
    const tokenStatus = editor.token !== '' ? t('settings.token.pending') : refEdited ? t('settings.token.afterSave') : t(`settings.token.${tokenSource}`)
    const tokenStored = info.token.configured && info.token.source === 'file'
    const tokenWritable = credentials !== null && info.credentials && (info.token.writable || !info.token.configured)
    const checkResult = result?.check
    const checkError = checkResult === 'failed' || (typeof checkResult === 'object' && !checkResult.ok)
    const resultError = checkError || result?.token === 'failed'
    const datalistId = `${prefix}-banks`
    const latest = settingsValue(snapshot.value)
    const diff = changedFields(editor.base, latest)

    /** @param {'done' | 'error' | 'warning' | 'ongoing'} state @param {string} text */
    const resultLine = (state, text) => h('p', { className: `hv-result-${state}` },
      h(P.StateDot, { state, size: state === 'ongoing' ? 12 : 8 }), ' ', text)

    /** @param {CheckResult | 'testing' | 'failed' | undefined} value */
    const checkText = (value) => {
      if (value === undefined) return null
      if (value === 'testing') return resultLine('ongoing', t('settings.testing'))
      if (value === 'failed') return resultLine('error', t('settings.check.failed'))
      if (!value.ok) {
        const key = value.code === 'auth' || value.code === 'timeout' || value.code === 'unreachable' || value.code === 'token' ? value.code : 'failed'
        return h(React.Fragment, null, resultLine('error', t(`settings.check.${key}`)), h('span', { className: 'hv-settings-target' }, value.apiUrl),
          key === 'failed' && value.error ? h('span', { className: 'hv-settings-target' }, value.error) : null)
      }
      return h(React.Fragment, null,
        resultLine('done', t('settings.check.ok', { count: value.total ?? value.banks?.length ?? 0 })),
        h('span', { className: 'hv-settings-target' }, value.apiUrl),
        value.bankFound === false ? resultLine('warning', t('settings.check.bankMissing', { bank: value.bankId })) : null)
    }

    return h('section', { ref: section, className: 'hv-settings', 'data-memory-viewer-settings': true },
      h('form', { noValidate: true, onSubmit: save, className: 'hv-settings-form' },
        h('div', { className: 'hv-settings-body' },
          !writable ? h('p', { role: 'status', className: 'hv-settings-notice' }, t(snapshot.status === 'loading' ? 'settings.loading' : 'settings.readOnly')) : null,
          conflict || notice === 'conflict' ? h('div', { role: 'alert', className: 'hv-settings-notice' },
            h('p', null, t('settings.conflict')),
            diff.length > 0 ? h('dl', { className: 'hv-settings-diff' }, diff.map((name) => h(React.Fragment, { key: name },
              h('dt', null, t(`settings.field.${name}`)),
              h('dd', null, `${t('settings.latest')}: ${latest[name] || '—'}`, h('br'), `${t('settings.mine')}: ${editor.draft[name] || '—'}`)))) : null,
            h('div', { className: 'hv-settings-noticeActions' }, button(t('settings.reload'), () => setConfirm('reload')), button(t('settings.rebase'), rebase))) : null,
          notice !== '' && notice !== 'conflict'
            ? h('p', { role: notice === 'restored' ? 'status' : 'alert', className: 'hv-settings-notice' }, t(`settings.notice.${notice}`))
            : null,
          info.legacyToken ? h('p', { role: 'status', className: 'hv-settings-notice' }, t('settings.legacyToken')) : null,

          h('div', { className: 'hv-settings-group' },
            field('apiUrl', t('settings.field.apiUrl'),
              input('apiUrl', { type: 'url', inputMode: 'url', autoComplete: 'url', maxLength: 2048, placeholder: info.fallback.apiUrl.value })),
            field('token', t('settings.field.token'),
              h(P.Input, {
                ...attrs('token', !tokenWritable), className: 'hv-settings-input', type: 'password', value: editor.token, autoComplete: 'new-password', spellCheck: false, maxLength: 8192,
                disabled: busy !== '' || !writable || !tokenWritable,
                placeholder: t(sources.apiToken === 'none' ? 'settings.token.placeholder' : 'settings.token.keep'),
                onChange: (/** @type {import('react').ChangeEvent<HTMLInputElement>} */ event) => edit({ token: event.target.value }, 'token'),
              }),
              h('span', { id: `${prefix}-token-status`, role: 'status', className: 'hv-settings-tokenState' },
                h(P.Tag, { tone: editor.token === '' && sources.apiToken !== 'none' ? 'neutral' : 'quiet' }, tokenStatus)),
              !tokenWritable ? t('settings.tokenUnavailable') : null),
            tokenStored && tokenWritable && editor.token === '' && !refEdited
              ? button(t('settings.token.remove'), () => {
                  removeTarget.current = editorRef.current.base.apiTokenEnv
                  setConfirm('removeToken')
                }, { variant: 'outline', size: 'sm', className: 'hv-settings-remove' })
              : null,
            h('details', { ref: advanced },
              h('summary', null, t('settings.advanced')),
              field('apiTokenEnv', t('settings.field.apiTokenEnv'),
                input('apiTokenEnv', { maxLength: 128, autoCapitalize: 'off', autoCorrect: 'off' }),
                null,
                t('settings.help.ref', { ref: DEFAULT_TOKEN_REF })),
              h('p', null, t(credentials === null || !info.credentials ? 'settings.help.tokenNoStore' : 'settings.help.token', { ref: editor.base.apiTokenEnv })),
              h('p', null, fallbackHelp('apiUrl')),
              h('p', null, fallbackHelp('bankId')),
              h('p', null, t(info.configFile.found ? 'settings.file.found' : 'settings.file.missing', { file: info.configFile.path })))),

          field('bankId', t('settings.field.bankId'),
            h(React.Fragment, null,
              input('bankId', { list: banks.length > 0 ? datalistId : undefined, maxLength: 256, autoCapitalize: 'off', autoCorrect: 'off', placeholder: info.fallback.bankId.value }),
              banks.length > 0 ? h('datalist', { id: datalistId }, banks.map((id) => h('option', { key: id, value: id }))) : null),
            null,
            t('settings.help.bank'))),

        h('div', { className: 'hv-settings-actions' },
          h('div', { role: resultError ? 'alert' : 'status', 'aria-live': 'polite', className: `hv-settings-result${resultError ? ' hv-settings-error' : ''}` },
            result !== null
              ? h(React.Fragment, null,
                  result.config && (checkResult === undefined || checkResult === 'testing') ? resultLine('done', t('settings.configSaved')) : null,
                  result.token ? resultLine(result.token === 'failed' ? 'error' : 'done', t(`settings.token.${result.token}`)) : null,
                  checkText(checkResult))
              : dirty ? h('span', { className: 'hv-settings-dirty' }, t('settings.dirty')) : null),
          dirty ? button(t('settings.discard'), () => setConfirm('discard'), { className: 'hv-settings-discard' }) : null,
          h(P.Button, {
            type: 'submit', variant: 'primary', className: 'hv-settings-save',
            disabled: busy !== '' || (dirty && !writable) || conflict,
          }, busy === 'save' ? t('settings.saving') : busy === 'test' ? t('settings.testing') : t('settings.save')))),
      h(ConfirmDialog, {
        t, kind: confirm,
        onCancel: () => { removeTarget.current = ''; setConfirm('') },
        onConfirm: () => {
          if (confirm === 'removeToken') return removeToken()
          reset()
        },
      }))
  }

  /**
   * A reopened editor waits for a save still writing from an earlier one, so
   * that save's late outcome cannot overwrite what is typed now.
   * @param {Parameters<typeof Editor>[0]} props
   */
  function Ready(props) {
    const [pending, setPending] = useState(() => props.memory?.pending(props.namespace))
    useEffect(() => {
      if (!pending) return
      let live = true
      const controller = new AbortController()
      // The description was read before those writes: read it again, then
      // open the editor unless more writes were queued meanwhile.
      pending.then(() => live ? props.reloadInfo(undefined, controller.signal) : null).then(() => {
        if (live) setPending(props.memory?.pending(props.namespace))
      })
      return () => { live = false; controller.abort() }
    }, [pending])
    if (pending) {
      return h('div', { className: 'hv-settings', role: 'status' }, h('p', null, props.t('settings.saving')))
    }
    return h(Editor, props)
  }

  /** The host Modal when present; otherwise a native confirm.
   * @param {{t: Translate, kind: string, onCancel: () => void, onConfirm: () => void}} props
   */
  function ConfirmDialog({ t, kind, onCancel, onConfirm }) {
    const removing = kind === 'removeToken'
    const title = t(removing ? 'settings.token.removeTitle' : 'settings.discardTitle')
    const description = t(removing ? 'settings.token.removeHelp' : 'settings.discardHelp')
    const confirmLabel = t(removing ? 'settings.token.remove' : 'settings.discard')
    useEffect(() => {
      if (kind === '' || P.Modal) return
      if (window.confirm(`${title}\n\n${description}`)) onConfirm()
      else onCancel()
    }, [kind])
    if (!P.Modal) return null
    return h(P.Modal, {
      open: kind !== '', onClose: onCancel, title, description, closeLabel: t('action.close'), className: 'hv-settings-confirm',
      footer: h(React.Fragment, null,
        h(P.Button, { type: 'button', variant: 'outline', className: 'hv-confirmAction hv-outline', onClick: onCancel }, t('settings.keepEditing')),
        h(P.Button, { type: 'button', variant: 'primary', className: 'hv-confirmAction', onClick: onConfirm }, confirmLabel)),
    })
  }

  /**
   * Loads the Host description, then the form for the namespace it names.
   * @param {{t: Translate, forms: {get(namespace: string): ConfigForm}, credentials: CredentialWriter | null,
   *   memory: DraftMemory | null, current?: () => boolean}} props
   */
  return function SettingsPage({ t, forms, credentials, memory, current = () => true }) {
    const [state, setState] = useState(/** @type {{info?: SettingsInfo, error?: boolean}} */ ({}))
    const [attempt, setAttempt] = useState(0)
    const mounted = useRef(true)
    useEffect(() => {
      mounted.current = true
      return () => { mounted.current = false }
    }, [])
    const reloadInfo = useCallback(async (/** @type {SettingsInfo | undefined} */ next, /** @type {AbortSignal | undefined} */ signal) => {
      if (next !== undefined) {
        if (mounted.current && current()) setState({ info: next })
        return next
      }
      try {
        const info = /** @type {SettingsInfo} */ (await api(ROUTES.settings, undefined, signal))
        if (mounted.current && current()) setState({ info })
        return info
      } catch {
        return null
      }
    }, [current])
    useEffect(() => {
      let live = true
      const controller = new AbortController()
      setState({})
      api(ROUTES.settings, undefined, controller.signal).then(
        (info) => { if (live && current()) setState({ info: /** @type {SettingsInfo} */ (info) }) },
        () => { if (live && current() && !controller.signal.aborted) setState({ error: true }) },
      )
      return () => { live = false; controller.abort() }
    }, [attempt])
    if (!state.info) {
      return h('div', { className: 'hv-settings', role: state.error ? 'alert' : 'status' },
        h('p', null, t(state.error ? 'settings.loadError' : 'settings.loading')),
        h('div', { className: 'hv-settings-noticeActions' },
          state.error ? h(P.Button, { type: 'button', variant: 'outline', className: 'hv-outline', onClick: () => setAttempt((n) => n + 1) }, t('action.retry')) : null))
    }
    const namespace = state.info.namespace
    return h(Ready, {
      key: namespace, t, info: state.info, form: forms.get(namespace), credentials, memory, namespace, current, reloadInfo,
    })
  }
}
