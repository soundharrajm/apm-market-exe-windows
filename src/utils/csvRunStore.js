// Saved CSV runs (desktop app only) -- thin wrapper over the csv-run-*
// handlers in electron/main.js. In the browser build every call is a no-op,
// so the runner works exactly as before there, just without saving.
const api = () => (typeof window !== 'undefined' ? window.electronAPI?.csvRuns : null)

export const csvRunsAvailable = () => !!api()

const noop = async () => null
const call = (name) => (...args) => (api() ? api()[name](...args) : noop())

// Every progress save also tells the app right away (no polling): History
// listens for these and updates that run's count / bar / status instantly.
const emit = (name, detail) => { try { window.dispatchEvent(new CustomEvent(name, { detail })) } catch { /* ignore */ } }
export const saveRunMeta     = (id, meta) => { const p = call('saveMeta')(id, meta); emit('apm-csv-run-updated', { id, meta }); return p }
export const saveRunInput    = call('saveInput')
export const resetRunResults = call('resetResults')
export const loadRun         = call('load')
// a name of your own for a run, shown in History (empty = back to the default)
export const renameRun       = (id, name) => { const p = call('rename')(id, name); emit('apm-csv-run-renamed', { id, name: String(name || '').trim() }); return p }
export const deleteRun       = (id) => { const p = call('remove')(id); emit('apm-csv-run-removed', { id }); return p }
export const listRuns        = async (requestId) => (api() ? api().list(requestId) : [])

// What goes to disk per row is kept small, so reopening a run after a
// restart stays quick even for big runs: the response body is saved up to
// SAVED_BODY_CHARS (enough for normal API responses, ~200 KB); anything
// longer is saved shortened and marked. The full body stays in memory for
// the current session (downloads during the run still get it).
const SAVED_BODY_CHARS = 200_000
export const appendRunResult = (id, r) => {
  if (!api()) return noop()
  let slim = r
  const full = r.rawBodyFull ?? r.rawBody
  if (r.rawBodyFull || (typeof r.rawBody === 'string' && r.rawBody.length > SAVED_BODY_CHARS)) {
    const body = typeof full === 'string' ? full : String(full ?? '')
    slim = { ...r, rawBodyFull: undefined, rawBody: body.slice(0, SAVED_BODY_CHARS), rawBodyTruncated: body.length > SAVED_BODY_CHARS || r.rawBodyTruncated, savedShortened: body.length > SAVED_BODY_CHARS }
  }
  return api().append(id, slim)
}

export const totalRunsSize = async () => (api()?.totalSize ? api().totalSize() : 0)

// ── Global "Keep history" setting ──
// One setting for ALL history: the request history (🕐 History panel) and
// saved CSV runs. 0 = keep forever (the default). Otherwise anything older
// than that many days is deleted at app start, every 6 hours, and when the
// setting changes. A CSV run that is open in a runner, or still running, is
// never auto-deleted.
export const KEEP_DAY_OPTIONS = [0, 1, 7, 15, 30, 60, 90]
const KEEP_KEY = 'apm_history_keep_days'
export const getKeepDays = () => {
  try {
    let v = localStorage.getItem(KEEP_KEY)
    if (v == null) v = localStorage.getItem('apm_csv_keep_days')   // earlier, CSV-only setting
    const n = Number(v)
    return KEEP_DAY_OPTIONS.includes(n) ? n : 0
  } catch { return 0 }
}
export const setKeepDays = (n) => { try { localStorage.setItem(KEEP_KEY, String(n)); window.dispatchEvent(new Event('apm-keep-days')) } catch { /* ignore */ } }
export const keepDaysLabel = (n) => (n ? `${n} day${n === 1 ? '' : 's'}` : 'Forever')
const openRunIds = () => {
  const ids = []
  try { for (let k = 0; k < localStorage.length; k++) { const key = localStorage.key(k); if (key?.startsWith('apm_csv_current_')) { const v = localStorage.getItem(key); if (v) ids.push(v) } } } catch { /* ignore */ }
  return ids
}
export const pruneOldRuns = async (days = getKeepDays()) => {
  if (!api()?.prune || !days) return 0
  try { return await api().prune(days, openRunIds()) } catch { return 0 }
}
export const formatBytes = (n) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : n >= 1e3 ? `${Math.round(n / 1e3)} KB` : `${n || 0} B`)

export const newRunId =() => `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`

// Which saved run each request's runner shows -- reopened on next start.
const curKey = (requestId) => `apm_csv_current_${requestId}`
export const getCurrentRunId = (requestId) => { try { return localStorage.getItem(curKey(requestId)) } catch { return null } }
export const setCurrentRunId = (requestId, id) => {
  try { if (id) localStorage.setItem(curKey(requestId), id); else localStorage.removeItem(curKey(requestId)) } catch { /* ignore */ }
}
