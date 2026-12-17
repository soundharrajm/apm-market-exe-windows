import { Fragment, useState, useEffect, useRef, useMemo, useCallback, lazy, Suspense } from 'react'
import { Box, Flex, Text, Input, Button, IconButton, Menu, MenuButton, MenuList, MenuItem, MenuDivider, Tooltip, useToast } from '@chakra-ui/react'
import { C, STORAGE_KEYS as SK } from './constants.jsx'
import {
  uid, getApiUrl, newRequest, newCollection, truncateResponseBody,
  importAnyFile, isNativeBackup, normalizeCollection, normalizeEnv, envVarMap, resolveTemplate,
  linkPostmanFiles, exportPostmanCollection, exportPostmanEnvironment, normalizeRequest, snapshotRequest,
} from './utils/helpers.js'

import Sidebar          from './components/Sidebar.jsx'
import EditableText     from './components/EditableText.jsx'
import RequestEditor    from './components/RequestEditor.jsx'
import RequestTabs      from './components/RequestTabs.jsx'
import ResponseViewer   from './components/ResponseViewer.jsx'
import InlineCsvRunner, { EtaText } from './components/InlineCsvRunner.jsx'
import IconRail from './components/IconRail.jsx'
import GlobalSearch from './components/GlobalSearch.jsx'
import CollectionVarsPanel from './components/CollectionVarsPanel.jsx'
import { pruneOldRuns, getKeepDays, setKeepDays, setCurrentRunId } from './utils/csvRunStore.js'
import ResizablePanes   from './components/ResizablePanes.jsx'
import { checkPreviousDrmCrash } from './utils/media.js'
// Loaded the first time they're opened (not at startup): the tool pages
// (the formatter pulls in a whole code editor), runners and dialogs.
const CollectionRunner    = lazy(() => import('./components/CollectionRunner.jsx'))
const HistoryPanel        = lazy(() => import('./components/HistoryPanel.jsx'))
const NetworkLogPanel     = lazy(() => import('./components/NetworkLogPanel.jsx'))
const IdExtractor         = lazy(() => import('./components/IdExtractor.jsx'))
const SchemaValidatorPage = lazy(() => import('./components/SchemaValidatorPage.jsx'))
const JsonComparatorPage  = lazy(() => import('./components/JsonComparatorPage.jsx'))
const JsonFormatterPage   = lazy(() => import('./components/JsonFormatterPage.jsx'))
const PlayerPage          = lazy(() => import('./components/PlayerPage.jsx'))
const VarSetPanel         = lazy(() => import('./components/VarSetPanel.jsx'))
const BackendSettings     = lazy(() => import('./components/BackendSettings.jsx'))
const HealthPanel         = lazy(() => import('./components/HealthPanel.jsx'))

export default function App() {
  const S = useStableFns()   // S('name', fn): same function identity every render, always runs the latest fn
  // If the last session crashed while starting DRM playback, say so (once)
  const toast = useToast()
  useEffect(() => {
    const msg = checkPreviousDrmCrash()
    if (msg) toast({ title: 'Recovered from a video player crash', description: msg, status: 'warning', duration: 15000, isClosable: true, position: 'top' })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // ── State ──────────────────────────────────────────────────────────────────
  // normalizeCollection/normalizeEnv repair anything saved by older versions
  // (missing arrays, non-string values, orphan folders) so nothing downstream
  // can crash on an old or hand-edited localStorage entry.
  const SK_VAR_SETS = 'apiforge_var_sets'
  const loadArr = (key) => { try { const v = JSON.parse(localStorage.getItem(key)); return Array.isArray(v) ? v : [] } catch { return [] } }
  // Three separate things, each saved under its own key:
  //   environments  ('apm_envs2')          { id, name }            -- group collections (collection.envId)
  //   variable sets ('apiforge_var_sets')  { id, name, vars:[…] }  -- named groups of variables
  //   collections   ('apiforge_collections')                       -- optional collection.varSetId
  // A collection's variable set is OPTIONAL: with none, only its own
  // collection variables are used.
  const [boot] = useState(() => {
    const rawEnvs = loadArr('apm_envs2')
    let rawSets = null
    try { rawSets = JSON.parse(localStorage.getItem(SK_VAR_SETS)) } catch { /* corrupt -> treated as none */ }
    let sets = Array.isArray(rawSets) ? rawSets.map(normalizeEnv) : []
    let cols = loadArr(SK.collections).map(normalizeCollection)
    if (!Array.isArray(rawSets)) {
      // First run of this version: the previous build kept variables inside
      // environments. Move each env's variables into a variable set of the
      // same name, and point that env's collections at it -- nothing lost.
      rawEnvs.forEach(e => {
        const vars = (Array.isArray(e?.vars) ? e.vars : []).filter(v => v && v.key)
        if (!vars.length) return
        const set = normalizeEnv({ id: `vs_${e.id}`, name: e.name, vars })
        sets.push(set)
        cols = cols.map(c => (c.envId === e.id && !c.varSetId ? { ...c, varSetId: set.id } : c))
      })
    }
    const envs = rawEnvs.filter(e => e && typeof e === 'object').map(e => ({ id: e.id || uid(), name: String(e.name || '').trim() || 'Environment' }))
    const setIds = new Set(sets.map(x => x.id))
    const envIds = new Set(envs.map(x => x.id))
    cols = cols.map(c => ({
      ...c,
      varSetId: c.varSetId && setIds.has(c.varSetId) ? c.varSetId : null,
      envId: c.envId && envIds.has(c.envId) ? c.envId : null,
    }))
    return { envs, sets, cols }
  })
  const [collections, setCollections] = useState(() => boot.cols)
  const [activeId,    setActiveId]    = useState(null)
  const [responses,   setResponses]   = useState({})
  // ── Keep each request's last response across restarts (desktop app) ──
  // Saved to disk when it arrives; loaded back once at start. A body over
  // 5 MB keeps only what's shown (the viewer says so). Responses that came
  // in while loading win over the saved ones.
  const respSaved = useRef(new Map())   // reqId -> response object last written
  const respLoaded = useRef(false)
  useEffect(() => {
    const api = window.electronAPI?.responses
    if (!api) { respLoaded.current = true; return }
    api.loadAll().then(saved => {
      Object.entries(saved || {}).forEach(([id, r]) => respSaved.current.set(id, r))
      setResponses(cur => {
        const next = { ...saved, ...cur }
        Object.keys(saved || {}).forEach(id => { if (cur[id]) return; respSaved.current.set(id, next[id]) })
        return next
      })
    }).catch(() => {}).finally(() => { respLoaded.current = true })
  }, [])
  useEffect(() => {
    const api = window.electronAPI?.responses
    if (!api || !respLoaded.current) return
    const t = setTimeout(() => {
      const ids = new Set([...Object.keys(responses), ...respSaved.current.keys()])
      ids.forEach(id => {
        const r = responses[id]
        if (respSaved.current.get(id) === r) return
        respSaved.current.set(id, r)
        if (!r) { respSaved.current.delete(id); api.remove(id).catch(() => {}); return }
        const FULL_MAX = 5_000_000
        const keepFull = typeof r.fullBody === 'string' && r.fullBody.length <= FULL_MAX
        const disk = { ...r, savedAt: r.savedAt || Date.now(),
          fullBody: keepFull ? r.fullBody : undefined,
          ...(typeof r.fullBody === 'string' && !keepFull ? { fullBodyLost: true } : {}) }
        api.save(id, disk).catch(() => {})
      })
    }, 400)
    return () => clearTimeout(t)
  }, [responses])
  // Per-tab "sending" state: one tab's request never shows a spinner or
  // disables Send in another tab, and two tabs can send at the same time.
  // (Response time now lives on each response object as .elapsed.)
  const [loadingIds,  setLoadingIds]  = useState(() => new Set())
  const cancelHandles = useRef(new Map())   // reqId → { key, abort } for its in-flight Send
  const setLoadingFor = (id, on) => setLoadingIds(ids => { const s = new Set(ids); if (on) s.add(id); else s.delete(id); return s })
  const loading = !!activeId && loadingIds.has(activeId)
  // each entry carries ts (when it was sent) for the "Keep history" setting;
  // older entries saved before that get today's time, so they age from now
  const [history,     setHistory]     = useState(() => { const now = Date.now(); return loadArr(SK.history).map(h => (h && h.ts ? h : { ...h, ts: now })) })
  // Ordered (not a Set, since tab display order matters) list of request
  // IDs currently open as tabs -- separate from activeId (which tab is
  // FRONT-most) the same way a browser distinguishes "open tabs" from
  // "the current tab". Persisted so tabs survive an app restart, same as
  // collections/history above.
  const [openTabIds, setOpenTabIds] = useState(() => loadArr(SK.openTabs))

  // Environments group collections; the selected one filters the sidebar.
  const [envs,      setEnvs]      = useState(() => boot.envs)
  const [varSets,   setVarSets]   = useState(() => boot.sets)
  const [activeEnv, setActiveEnv] = useState(() => localStorage.getItem('apm_active_env') || null)

  // UI state
  const [showHist,   setShowHist]   = useState(false)
  const [showNetworkLog, setShowNetworkLog] = useState(false)
  const [showBackend, setShowBackend] = useState(false)   // browser build: backend proxy URL
  const [showHealth, setShowHealth] = useState(false)     // browser build: backend health check
  const [networkLog, setNetworkLog] = useState([])
  const [runnerColId, setRunnerColId] = useState(null)
  // Which CSV runners are open / minimized / maximized is remembered, so
  // after a restart they reopen (each runner then reloads its saved run).
  const csvUi = useMemo(() => { try { return JSON.parse(localStorage.getItem('apm_csv_ui')) || {} } catch { return {} } }, [])
  const [openCsvIds, setOpenCsvIds] = useState(() => new Set(Array.isArray(csvUi.open) ? csvUi.open : []))   // request ids that have an open CSV runner — kept mounted across tab switches
  const [minCsvIds, setMinCsvIds] = useState(() => new Set(Array.isArray(csvUi.min) ? csvUi.min : []))     // …of those, the ones minimized to the slim bar (response visible)
  const [maxCsvIds, setMaxCsvIds] = useState(() => new Set(Array.isArray(csvUi.max) ? csvUi.max : []))     // …and the ones maximized over the whole request area
  useEffect(() => {
    try { localStorage.setItem('apm_csv_ui', JSON.stringify({ open: [...openCsvIds], min: [...minCsvIds], max: [...maxCsvIds] })) } catch { /* ignore */ }
  }, [openCsvIds, minCsvIds, maxCsvIds])
  // Run progress lives in a tiny store, NOT App state: only the minimized
  // progress bar subscribes to it, so a running CSV no longer redraws the
  // whole app (sidebar, tabs, editor…) several times a second.
  const csvStatusStore = useRef(null)
  if (!csvStatusStore.current) csvStatusStore.current = createStatusStore()
  const [csvClear, setCsvClear] = useState({})                    // id → clear signal counter
  const [csvResume, setCsvResume] = useState({})                  // id → resume signal counter
  const [csvOpenRun, setCsvOpenRun] = useState({})                // id → { id: saved run id, n } to open from 🕐 History
  const setInSet = (setter, id, on) => setter(ids => { const s = new Set(ids); if (on) s.add(id); else s.delete(id); return s })
  const closeCsv = (id) => {
    setInSet(setOpenCsvIds, id, false); setInSet(setMinCsvIds, id, false); setInSet(setMaxCsvIds, id, false)
    csvStatusStore.current.del(id)
  }
  // { kind: 'ok' | 'error', lines: string[] } -- import results incl. warnings
  const [importNotice, setImportNotice] = useState(null)
  const noticeTimer = useRef(null)
  const [varSetPanelId, setVarSetPanelId] = useState(undefined)   // undefined = closed
  const [colVarsId, setColVarsId] = useState(null)               // collection whose own variables are being edited

  // ── Responsive layout ────────────────────────────────────────────────────
  const [winW, setWinW] = useState(() => (typeof window !== 'undefined' ? window.innerWidth : 1280))
  useEffect(() => {
    let raf = 0
    const onResize = () => { cancelAnimationFrame(raf); raf = requestAnimationFrame(() => setWinW(window.innerWidth)) }
    window.addEventListener('resize', onResize)
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', onResize) }
  }, [])
  const narrowWin = winW < 960    // tighter topbar
  const wideWin = winW >= 1360    // room for the tool names next to their icons in the topbar
  const tinyWin = winW < 640      // tools in a ⋯ menu, sidebar as an overlay drawer
  // Sidebar width: drag its right edge to resize (double-click the edge to
  // reset). Remembered between sessions; clamped so the editor keeps room.
  const SIDEBAR_MIN = 180
  const sidebarMax = Math.max(SIDEBAR_MIN, Math.min(640, Math.round(winW * 0.55)))
  const [sidebarWPref, setSidebarWPref] = useState(() => {
    try { const v = parseInt(localStorage.getItem('apm_sidebar_w') || '', 10); return Number.isFinite(v) ? v : null } catch { return null }
  })
  useEffect(() => { try { if (sidebarWPref == null) localStorage.removeItem('apm_sidebar_w'); else localStorage.setItem('apm_sidebar_w', String(sidebarWPref)) } catch { /* ignore */ } }, [sidebarWPref])
  const sidebarW = Math.min(sidebarMax, Math.max(SIDEBAR_MIN, sidebarWPref ?? (narrowWin ? 210 : 240)))
  const [resizingSidebar, setResizingSidebar] = useState(false)
  const startSidebarResize = (e) => {
    e.preventDefault()
    const startX = e.clientX
    const startW = sidebarW
    setResizingSidebar(true)
    const onMove = (ev) => setSidebarWPref(Math.min(sidebarMax, Math.max(SIDEBAR_MIN, startW + ev.clientX - startX)))
    const onUp = () => {
      setResizingSidebar(false)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }
  // a request just created from "+": its name opens in edit mode in the sidebar
  const [renamingReqId, setRenamingReqId] = useState(null)
  const [editingEnvId, setEditingEnvId] = useState(null)   // top-bar env rename
  const [sidebarOpen, setSidebarOpen] = useState(() => localStorage.getItem('apm_sidebar_open') !== '0' && (typeof window === 'undefined' || window.innerWidth >= 640))
  // the left icon bar can be hidden on its own (independent of the collections panel)
  const [railOpen, setRailOpen] = useState(() => { try { return localStorage.getItem('apm_rail_open') !== '0' } catch { return true } })
  useEffect(() => { try { localStorage.setItem('apm_rail_open', railOpen ? '1' : '0') } catch { /* ignore */ } }, [railOpen])
  // Ctrl/⌘ B: collections panel · Ctrl/⌘ Shift B: icon bar
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || e.altKey || e.key.toLowerCase() !== 'b') return
      e.preventDefault()
      if (e.shiftKey) setRailOpen(o => !o)
      else setSidebarOpen(o => !o)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => { try { localStorage.setItem('apm_sidebar_open', sidebarOpen ? '1' : '0') } catch { /* ignore */ } }, [sidebarOpen])
  // entering tiny mode closes the drawer; it opens on demand from ☰
  const wasTiny = useRef(tinyWin)
  useEffect(() => { if (tinyWin && !wasTiny.current) setSidebarOpen(false); wasTiny.current = tinyWin }, [tinyWin])
  const [envSearch, setEnvSearch] = useState('')
  const [showIdTool, setShowIdTool] = useState(false)
  // Switches the ENTIRE main content area, not a modal overlay -- these
  // are full pages (as asked), not popups. 'request' is the normal
  // RequestEditor/ResponseViewer split; the other two replace it
  // entirely while active.
  const [currentView, setCurrentView] = useState('request') // 'request' | 'schema' | 'compare' | 'format' | 'player'
  useEffect(() => {
    if (currentView === 'request') return
    const onKey = (e) => {
      if (e.key !== 'Escape' || e.defaultPrevented) return
      const t = e.target
      if (t?.closest?.('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return
      setCurrentView('request')
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [currentView])
  // tool pages opened at least once (kept mounted afterwards)
  const [visitedViews, setVisitedViews] = useState(() => new Set())
  useEffect(() => { if (currentView !== 'request' && !visitedViews.has(currentView)) setVisitedViews(v => new Set(v).add(currentView)) }, [currentView]) // eslint-disable-line react-hooks/exhaustive-deps
  const [showColPicker, setShowColPicker] = useState(false)

  // Env creation inline
  const [creatingEnv, setCreatingEnv] = useState(false)
  const [newEnvName,  setNewEnvName]  = useState('')
  const newEnvInputRef = useRef(null)

  const importRef = useRef(null)

  // ── Page title ──────────────────────────────────────────────────────────────
  useEffect(() => { document.title = 'API Market' }, [])

  useEffect(() => {
    if (!window.electronAPI?.onNetworkLogEntry) return
    window.electronAPI.onNetworkLogEntry((entry) => {
      // the DRM player window's traffic (segments!) has its own limit, so it
      // never pushes your API requests out of the log
      setNetworkLog(prev => {
        const next = [entry, ...prev]
        let api = 0, player = 0
        return next.filter(e => (e.source === 'player' ? ++player <= 300 : ++api <= 100))
      })
    })
    return () => window.electronAPI.offNetworkLogEntry?.()
  }, [])


  // ── Persist ─────────────────────────────────────────────────────────────────
  // Saving is debounced (~400ms) and flushed on close: JSON-serialising
  // every collection on every keystroke made typing laggy on big collections.
  const persistTimers = useRef({})
  const persistLatest = useRef({})
  const writeNow = (key) => {
    const value = persistLatest.current[key]
    delete persistLatest.current[key]
    if (value === undefined) return
    try { localStorage.setItem(key, JSON.stringify(value)) }
    catch (e) { showNotice('error', [`Couldn't save ${key} — browser storage is full (${e.name}). Delete or export large collections.`]) }
  }
  const persist = (key, value) => {
    persistLatest.current[key] = value
    clearTimeout(persistTimers.current[key])
    // window.__APM_PERSIST_MS__ only exists in automated tests (0 = save immediately)
    persistTimers.current[key] = setTimeout(() => writeNow(key), window.__APM_PERSIST_MS__ ?? 400)
  }
  useEffect(() => {
    const flushAll = () => Object.keys(persistLatest.current).forEach(k => { clearTimeout(persistTimers.current[k]); writeNow(k) })
    window.addEventListener('beforeunload', flushAll)
    window.addEventListener('pagehide', flushAll)
    return () => { flushAll(); window.removeEventListener('beforeunload', flushAll); window.removeEventListener('pagehide', flushAll) }
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { persist(SK.collections, collections) }, [collections])
  useEffect(() => { persist(SK.history, history) }, [history])
  useEffect(() => { persist(SK.openTabs, openTabIds) }, [openTabIds])
  useEffect(() => { try { if (activeId) localStorage.setItem('apm_active_tab', activeId) } catch { /* ignore */ } }, [activeId])
  // Global "Keep history" (🕐 History panel): deletes request history AND
  // saved CSV runs older than the chosen number of days -- at start, every
  // 6 hours while the app stays open, and right away when it's changed.
  const [keepDays, setKeepDaysState] = useState(getKeepDays)
  // 🕐 History → CSV runs → click: open that request's tab + CSV runner on the run
  // Put back a request that was deleted, from the copy History kept: into its
  // old collection if that still exists, else one in the current environment,
  // else a new "Restored requests" collection. Returns the request's id.
  const restoreRequest = ({ id, colId, snap, name, method, url }) => {
    const base = snap || { name, method, url }
    const reqId = id && !findReqById(id) ? id : uid()
    const req = normalizeRequest({ ...newRequest(), ...base, id: reqId, folderId: null })
    if (!snap && !base.name) req.name = String(url || '').split('?')[0].split('/').filter(Boolean).pop() || 'Request'
    let target = collections.find(c => c.id === colId)
      || (activeEnv ? collections.find(c => (c.envId || null) === activeEnv) : null)
      || collections[0]
    if (target) {
      const tid = target.id
      setCollections(cs => cs.map(c => (c.id === tid ? { ...c, requests: [...c.requests, req] } : c)))
    } else {
      target = { ...newCollection('Restored requests'), envId: activeEnv || null, requests: [req] }
      const col = target
      setCollections(cs => [...cs, col])
    }
    if (activeEnv && (target.envId || null) !== activeEnv) setActiveEnv(target.envId || null)
    toast({ title: `Restored “${req.name}”`, description: `It had been deleted — added back to ${target.name || 'a collection'}.`, status: 'success', duration: 4000, position: 'bottom-right' })
    return reqId
  }

  const openSavedCsvRun = (meta) => {
    let reqId = meta?.requestId
    if (!reqId) return
    // its request was deleted: restore it from the copy saved with the run
    if (!findReqById(reqId)) reqId = restoreRequest({ id: reqId, colId: meta.colId, snap: meta.requestSnap, name: meta.requestName, method: meta.method, url: meta.url })
    const col = findColByReqId(reqId)
    if (activeEnv && col && col.envId !== activeEnv) setActiveEnv(null)   // its collection is in another environment
    // a runner not open yet loads this run when it starts; an open one gets the signal
    if (!openCsvIds.has(reqId)) setCurrentRunId(reqId, meta.id)
    else setCsvOpenRun(o => ({ ...o, [reqId]: { id: meta.id, n: (o[reqId]?.n || 0) + 1 } }))
    openTab(reqId)
    setInSet(setOpenCsvIds, reqId, true); setInSet(setMinCsvIds, reqId, false)
  }
  const pruneAllHistory = (days) => {
    if (!days) return
    const cutoff = Date.now() - days * 86400000
    setHistory(h => { const n = h.filter(x => !x?.ts || x.ts >= cutoff); return n.length === h.length ? h : n })
    window.electronAPI?.responses?.prune(days).catch?.(() => {})   // saved responses follow the same setting
    return pruneOldRuns(days)
  }
  useEffect(() => {
    pruneAllHistory(getKeepDays())
    const t = setInterval(() => pruneAllHistory(getKeepDays()), 6 * 3600000)
    // kept in sync if the setting is changed from anywhere else
    const onChange = () => { const d = getKeepDays(); setKeepDaysState(d); pruneAllHistory(d) }
    window.addEventListener('apm-keep-days', onChange)
    return () => { clearInterval(t); window.removeEventListener('apm-keep-days', onChange) }
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { persist('apm_envs2', envs) }, [envs])
  useEffect(() => { persist(SK_VAR_SETS, varSets) }, [varSets])
  useEffect(() => { if (activeEnv) { localStorage.setItem('apm_active_env', activeEnv) } else { localStorage.removeItem('apm_active_env') } }, [activeEnv])

  // Focus new env input when shown
  useEffect(() => { if (creatingEnv) setTimeout(() => newEnvInputRef.current?.focus(), 50) }, [creatingEnv])

  // Restores which tab was in front on the last run -- only on initial
  // mount (empty deps), so this never fights with the user actively
  // switching/closing tabs afterward. Guarded on collections.length so
  // this doesn't fire before collections have loaded from localStorage
  // (both are read synchronously in useState initializers above, so in
  // practice this condition is already satisfied by the first render,
  // but the guard costs nothing and removes any doubt).
  useEffect(() => {
    if (collections.length && !activeId) {
      const valid = (id) => id && openTabIds.includes(id) && collections.some(c => c.requests.some(r => r.id === id))
      let lastActive = null
      try { lastActive = localStorage.getItem('apm_active_tab') } catch { /* ignore */ }
      const firstValidTab = valid(lastActive) ? lastActive : openTabIds.find(valid)
      if (firstValidTab) setActiveId(firstValidTab)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // ── Derived ──────────────────────────────────────────────────────────────────
  // Filter collections by the selected environment; "All" shows everything
  // (All memoized: these used to be rebuilt -- scanning every request of
  // every collection -- on each render, and the new arrays/objects made the
  // sidebar, tabs and editor redraw even when nothing they show changed.)
  const visibleCollections = useMemo(() => (activeEnv ? collections.filter(c => c.envId === activeEnv) : collections), [collections, activeEnv])

  // id → request / collection, built once per change instead of a full scan per lookup
  const reqIndex = useMemo(() => {
    const req = new Map(), col = new Map()
    for (const c of collections) for (const r of c.requests) { req.set(r.id, r); col.set(r.id, c) }
    return { req, col }
  }, [collections])
  const activeReq = reqIndex.req.get(activeId) || null
  const activeCol = reqIndex.col.get(activeId)
  const runnerCol = collections.find(c => c.id === runnerColId) || null

  // Filters out any tab whose request no longer exists -- e.g. a whole
  // collection got deleted, which orphans its requests' tab entries
  // without going through deleteReq's own cleanup (that only handles a
  // single request being deleted, not a whole collection at once).
  const validOpenTabIds = useMemo(() => openTabIds.filter(id => reqIndex.req.has(id)), [openTabIds, reqIndex])

  // Tabs follow the environment filter: only tabs of collections in the
  // selected environment are shown (others stay open and come back when you
  // switch to their environment or to "All").
  const visibleReqIds = useMemo(() => new Set(visibleCollections.flatMap(c => c.requests.map(r => r.id))), [visibleCollections])
  const shownTabKey = validOpenTabIds.filter(id => visibleReqIds.has(id)).join(',')
  const shownTabIds = useMemo(() => (shownTabKey ? shownTabKey.split(',') : []), [shownTabKey])
  // Each environment remembers its own selected tab, so switching to another
  // environment (even a new, empty one) and back reopens the tabs where you
  // left them instead of showing the start screen.
  const lastTabByEnv = useRef((() => { try { return JSON.parse(localStorage.getItem('apm_last_tab_by_env')) || {} } catch { return {} } })())
  useEffect(() => {
    if (!activeId || !visibleReqIds.has(activeId)) return
    lastTabByEnv.current[activeEnv || '*'] = activeId
    try { localStorage.setItem('apm_last_tab_by_env', JSON.stringify(lastTabByEnv.current)) } catch { /* ignore */ }
  }, [activeId, activeEnv])   // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (activeId && visibleReqIds.has(activeId)) return
    const remembered = lastTabByEnv.current[activeEnv || '*']
    const next = shownTabIds.includes(remembered) ? remembered : (shownTabIds[shownTabIds.length - 1] ?? null)
    if (next !== activeId) setActiveId(next)
  }, [activeEnv, activeId, shownTabKey])   // eslint-disable-line react-hooks/exhaustive-deps

  // Look up any request/collection by id — not just the currently active one.
  // Needed so background (hidden but still-mounted) CSV runners resolve the right data.
  const findReqById    = useCallback((id) => reqIndex.req.get(id) || null, [reqIndex])
  const findColByReqId = useCallback((id) => reqIndex.col.get(id), [reqIndex])
  // Variables for a request = its collection's chosen variable set (optional)
  // over the collection's own variables; an empty set value falls back to
  // the collection's (lookupVar in helpers.js). No set -> collection vars only.
  // (`envVars` is the prop name the editors/runners already use for this layer.)
  const setById        = (id) => varSets.find(v => v.id === id) || null
  const envVarsForCol  = (col) => envVarMap(setById(col?.varSetId))
  const activeVarSet   = setById(activeCol?.varSetId)
  const envVars        = useMemo(() => envVarMap(activeVarSet), [activeVarSet])
  const activeColVars  = activeCol?.vars || EMPTY_OBJ

  // Where an edited/extracted {{var}} value goes: into the collection's
  // variable set if that set defines the variable, else the collection vars.
  const setVar = (colId, key, value) => {
    if (!key) return
    const col = collections.find(c => c.id === colId)
    const set = setById(col?.varSetId)
    if (set && (set.vars || []).some(v => v.key === key)) {
      setVarSets(vs => vs.map(x => (x.id !== set.id ? x : { ...x, vars: x.vars.map(v => (v.key === key ? { ...v, value: String(value), enabled: true } : v)) })))
    } else if (colId) {
      setCollections(cs => cs.map(c => (c.id === colId ? { ...c, vars: { ...c.vars, [key]: String(value) } } : c)))
    }
  }
  const setVars = (colId, updates) => Object.entries(updates).forEach(([k, v]) => setVar(colId, k, v))

  // ── Env actions ──────────────────────────────────────────────────────────────
  const confirmNewEnv = () => {
    const name = newEnvName.trim()
    if (!name) { setCreatingEnv(false); setNewEnvName(''); return }
    const e = { id: uid(), name }
    setEnvs(es => [...es, e])
    setActiveEnv(e.id)
    setCreatingEnv(false)
    setNewEnvName('')
  }

  const renameEnv = (id, name) => {
    const n = String(name || '').trim()
    if (n) setEnvs(es => es.map(e => (e.id === id ? { ...e, name: n } : e)))
  }

  const deleteEnv = (id) => {
    setEnvs(es => es.filter(e => e.id !== id))
    if (activeEnv === id) setActiveEnv(null)
    // unlink collections from deleted env
    setCollections(cs => cs.map(c => c.envId === id ? { ...c, envId: null } : c))
  }

  // ── Collection / Request actions ────────────────────────────────────────────
  const updateReq = (updated) => setCollections(cs => cs.map(c => ({ ...c, requests: c.requests.map(r => r.id === updated.id ? updated : r) })))
  // Drag-to-reorder in the sidebar: put a request above / below another one
  // (taking that one's folder), or at the end of a folder / the top level.
  const moveRequest = (colId, reqId, { targetId, pos, folderId }) => {
    setCollections(cs => cs.map(c => {
      if (c.id !== colId) return c
      const moving = c.requests.find(r => r.id === reqId)
      if (!moving || reqId === targetId) return c
      const rest = c.requests.filter(r => r.id !== reqId)
      const moved = { ...moving, folderId: folderId || null }
      let at
      if (targetId) {
        const ti = rest.findIndex(r => r.id === targetId)
        at = ti < 0 ? rest.length : pos === 'before' ? ti : ti + 1
      } else {
        // end of the folder / top level: after its last request
        let last = -1
        rest.forEach((r, i) => { if ((r.folderId || null) === (folderId || null)) last = i })
        at = last < 0 ? rest.length : last + 1
      }
      const next = [...rest.slice(0, at), moved, ...rest.slice(at)]
      if (next.every((r, i) => r === c.requests[i])) return c
      return { ...c, requests: next }
    }))
  }

  // Drag a collection row above / below another one in the sidebar
  const moveCollection = (colId, targetId, pos) => {
    setCollections(cs => {
      const moving = cs.find(c => c.id === colId)
      if (!moving || colId === targetId) return cs
      const rest = cs.filter(c => c.id !== colId)
      const ti = rest.findIndex(c => c.id === targetId)
      if (ti < 0) return cs
      const at = pos === 'before' ? ti : ti + 1
      return [...rest.slice(0, at), moving, ...rest.slice(at)]
    })
  }

  const renameReq = (reqId, name) => {
    const n = String(name || '').trim()
    if (n) setCollections(cs => cs.map(c => ({ ...c, requests: c.requests.map(r => (r.id === reqId ? { ...r, name: n } : r)) })))
  }

  const newReq = (colId, folderId = null) => {
    const req = newRequest(folderId)
    if (!colId && collections.length === 0) {
      const col = { ...newCollection(), envId: activeEnv || null }
      col.requests.push(req)
      setCollections([col])
    } else {
      const tid = colId || (visibleCollections[0]?.id) || collections[0]?.id
      setCollections(cs => cs.map(c => c.id === tid ? { ...c, requests: [...c.requests, req] } : c))
    }
    openTab(req.id)
    // let the user name it right away instead of leaving "New Request"
    if (sidebarOpen) setRenamingReqId(req.id)
  }

  // Central "make this request the active one" entry point for every
  // place that used to call setActiveId directly for that purpose
  // (sidebar clicks, history clicks, opening a newly-created or
  // newly-imported request) -- adds it to the open-tabs list first if
  // it isn't already there, same as clicking a link that opens a new
  // browser tab (or switches to it, if already open).
  const openTab = (reqId) => {
    setCurrentView('request')   // e.g. clicked in the sidebar while a tool page is open
    setRenamingReqId(r => (r === reqId ? r : null))
    setOpenTabIds(ids => ids.includes(reqId) ? ids : [...ids, reqId])
    setActiveId(reqId)
    // Opening a request hidden by the env filter (e.g. from History):
    // switch the filter to that collection's env so it's actually visible.
    const col = collections.find(c => c.requests.some(r => r.id === reqId))
    if (col && activeEnv && col.envId !== activeEnv) setActiveEnv(col.envId || null)
  }

  // Closing the active tab switches to whichever tab was immediately to
  // its LEFT (or the new first tab, if it was the leftmost) -- matches
  // standard browser-tab behavior, so closing doesn't jump somewhere
  // unexpected. Closing a tab that ISN'T the active one just removes it
  // from the list without touching which tab is currently active at all.
  const closeTab = (reqId) => {
    setOpenTabIds(ids => {
      const idx = ids.indexOf(reqId)
      const next = ids.filter(id => id !== reqId)
      if (activeId === reqId) {
        const fallback = next[Math.max(0, idx - 1)] ?? next[0] ?? null
        setActiveId(fallback)
      }
      return next
    })
  }

  // Close several tabs at once (tab menu: Close others / Close to the right).
  // If the active tab goes, the nearest surviving tab to its left (else
  // right) becomes active.
  const closeTabs = (rm) => {
    const gone = new Set(rm)
    setOpenTabIds(ids => {
      const next = ids.filter(id => !gone.has(id))
      if (gone.has(activeId)) {
        const idx = ids.indexOf(activeId)
        const fb = [...ids.slice(0, idx).reverse(), ...ids.slice(idx + 1)].find(id => !gone.has(id)) ?? null
        setActiveId(fb)
      }
      return next
    })
  }

  // Entry point for both "+ New Request" buttons -- previously they
  // called newReq(null) directly, which silently saved into whichever
  // collection happened to be first, with no indication to the user
  // which one that even was. Now: with 0 collections, there's nothing to
  // ask (one gets created automatically, same as before). With exactly 1
  // collection, there's no real choice to make, so asking would just be
  // an extra click for no reason. With 2+, it's genuinely ambiguous which
  // one the user meant -- show the picker instead of guessing.
  const requestNewReq = () => {
    if (collections.length <= 1) {
      newReq(null)
    } else {
      setShowColPicker(true)
    }
  }

  const addCollection = () => {
    const col = { ...newCollection(), envId: activeEnv || null }
    setCollections(cs => [...cs, col])
  }

  const deleteReq = (colId, reqId) => {
    setCollections(cs => cs.map(c => c.id === colId ? { ...c, requests: c.requests.filter(r => r.id !== reqId) } : c))
    closeTab(reqId)
    setOpenCsvIds(ids => { if (!ids.has(reqId)) return ids; const s = new Set(ids); s.delete(reqId); return s })
  }

  // ── Folder actions ───────────────────────────────────────────────────────────
  // Folders are a flat list with parentId pointers (see importPostmanCollection
  // in helpers.js for why), not actually-nested objects -- so every one of
  // these is a plain array operation, no tree-walking needed.
  const addFolder = (colId, parentId = null) => {
    const folder = { id: uid(), name: 'New Folder', parentId }
    setCollections(cs => cs.map(c => c.id === colId ? { ...c, folders: [...(c.folders || []), folder] } : c))
  }

  const renameFolder = (colId, folderId, name) => {
    setCollections(cs => cs.map(c => c.id === colId
      ? { ...c, folders: (c.folders || []).map(f => f.id === folderId ? { ...f, name } : f) }
      : c))
  }

  // Deleting a folder ungroups whatever was directly inside it (both
  // requests and sub-folders) up to ITS parent, rather than deleting
  // that data -- losing a whole folder's worth of requests because of
  // one misclick would be a much worse failure mode than them just
  // reappearing one level up, no longer grouped.
  const deleteFolder = (colId, folderId) => {
    setCollections(cs => cs.map(c => {
      if (c.id !== colId) return c
      const folder = (c.folders || []).find(f => f.id === folderId)
      const parentId = folder?.parentId ?? null
      return {
        ...c,
        folders : (c.folders || []).filter(f => f.id !== folderId).map(f => f.parentId === folderId ? { ...f, parentId } : f),
        requests: c.requests.map(r => r.folderId === folderId ? { ...r, folderId: parentId } : r),
      }
    }))
  }

  // Full-fidelity Postman v2.1 export (params, auth, form/urlencoded/
  // multipart bodies, raw language, folders, disabled rows) -- the previous
  // export dropped all of those, so re-importing an exported collection lost
  // data. Round-trips through importAnyFile.
  const downloadJson = (obj, name) => {
    const blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' })
    const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name.replace(/[\\/:*?"<>|]/g, '_'); a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  const exportCollection  = (col) => downloadJson(exportPostmanCollection(col), `${col.name || 'collection'}.postman_collection.json`)
  // Variable sets export in Postman environment format (importable in Postman too)
  const exportVarSet = (set) => downloadJson(exportPostmanEnvironment(set), `${set.name || 'variables'}.postman_environment.json`)

  // ── Import ──────────────────────────────────────────────────────────────────
  const showNotice = (kind, lines) => {
    clearTimeout(noticeTimer.current)
    setImportNotice({ kind, lines })
    // plain successes fade out; anything with warnings/errors stays until closed
    if (kind === 'ok' && !lines.some(l => l.startsWith('⚠') || l.startsWith('✗'))) {
      noticeTimer.current = setTimeout(() => setImportNotice(null), 6000)
    }
  }

  // Merge an imported env into an existing one with the same name instead of
  // creating duplicates on re-import. Imported values win, except an empty
  // imported value never wipes a value the user already filled in (tokens).
  const mergeEnv = (existing, incoming) => {
    const byKey = new Map((existing.vars || []).filter(v => v.key).map(v => [v.key, v]))
    ;(incoming.vars || []).filter(v => v.key).forEach(v => {
      const old = byKey.get(v.key)
      byKey.set(v.key, old ? { ...old, value: v.value !== '' ? v.value : old.value, enabled: v.enabled } : v)
    })
    return normalizeEnv({ ...existing, vars: [...byKey.values()] })
  }

  // Native backups keep their ids -- re-id anything that would collide with
  // what's already loaded (tabs/responses are keyed by request id).
  const reIdClashes = (cols, existing) => {
    const colIds = new Set(existing.map(c => c.id))
    const reqIds = new Set(existing.flatMap(c => c.requests.map(r => r.id)))
    return cols.map(c => ({
      ...c,
      id: colIds.has(c.id) ? uid() : c.id,
      requests: c.requests.map(r => (reqIds.has(r.id) ? { ...r, id: uid() } : r)),
    }))
  }

  const handleImport = async (e) => {
    const files = Array.from(e.target.files || [])
    e.target.value = ''
    if (!files.length) return

    const lines = []
    const newCols = []
    const newEnvs = []
    let failed = 0

    for (const file of files) {
      let text
      try { text = await file.text() } catch (err) { lines.push(`✗ ${file.name}: couldn't read file (${err.message})`); failed++; continue }

      // API Market's own backup format -- restore (replace) or add alongside
      let parsed = null
      try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { /* not JSON (maybe YAML/cURL) -- importAnyFile handles it */ }
      if (isNativeBackup(parsed)) {
        const cols = parsed.collections.map(normalizeCollection)
        const replace = window.confirm(`"${file.name}" is an API Market backup with ${cols.length} collection(s).\n\nOK = replace your current collections\nCancel = add them alongside`)
        if (replace) {
          setCollections(cols)
          setOpenTabIds([]); setActiveId(null); setResponses({})
          if (Array.isArray(parsed.history) && parsed.history.length) setHistory(parsed.history)
          if (Array.isArray(parsed.envs)) setEnvs(parsed.envs.filter(Boolean).map(e => ({ id: e.id || uid(), name: String(e.name || 'Environment') })))
          if (Array.isArray(parsed.varSets)) setVarSets(parsed.varSets.map(normalizeEnv))
        } else {
          newCols.push(...reIdClashes(cols, [...collections, ...newCols]))
        }
        lines.push(`✓ ${file.name}: API Market backup — ${cols.length} collection(s) ${replace ? 'restored' : 'added'}`)
        continue
      }

      const r = importAnyFile(text, file.name)
      if (!r.ok) { lines.push(`✗ ${file.name}: ${r.error}`); failed++; continue }
      newCols.push(...r.collections)
      newEnvs.push(...r.envs)
      const parts = []
      if (r.collections.length) parts.push(`${r.collections.length} collection(s), ${r.collections.reduce((n, c) => n + c.requests.length, 0)} request(s)`)
      if (r.envs.length) parts.push(`${r.envs.length} environment(s)`)
      lines.push(`✓ ${file.name}: ${parts.join(', ')}${r.format ? ` [${r.format}]` : ''}`)
      r.warnings.forEach(w => lines.push(`⚠ ${w}`))
    }

    // Postman environments come in as VARIABLE SETS (merged by name, so
    // re-importing updates the set instead of duplicating it)
    const finalSets = [...varSets]
    const importedSetIds = []
    for (const set of newEnvs) {
      const idx = finalSets.findIndex(x => x.name.trim().toLowerCase() === set.name.trim().toLowerCase())
      if (idx >= 0) { finalSets[idx] = mergeEnv(finalSets[idx], set); importedSetIds.push(finalSets[idx].id); lines.push(`↻ Environment variables "${set.name}" already existed — values merged`) }
      else { finalSets.push(set); importedSetIds.push(set.id) }
    }
    if (newEnvs.length) setVarSets(finalSets)

    // Collections go into the selected environment (so they're visible).
    // If exactly one variable set came in with them, the collections use it;
    // otherwise they keep none (choose later with the "Variable Set" button).
    const autoSet = importedSetIds.length === 1 && newCols.length ? importedSetIds[0] : null
    if (newCols.length) {
      const setIds = new Set(finalSets.map(x => x.id))
      const cols = newCols.map(c => ({
        ...c,
        envId: activeEnv || null,
        varSetId: autoSet || (c.varSetId && setIds.has(c.varSetId) ? c.varSetId : null),
      }))
      setCollections(cs => [...cs, ...cols])
      const first = cols.find(c => c.requests.length)
      if (first) { localStorage.setItem('apiforge_expanded_col', first.id); openTab(first.requests[0].id) }
      if (activeEnv) lines.push(`→ Added to environment "${envs.find(e => e.id === activeEnv)?.name}"`)
    }
    if (autoSet) lines.push(`→ Collection(s) use environment variables "${finalSets.find(x => x.id === autoSet)?.name}" (change it with the ▾ next to the collection, or in Environment variables)`)
    else if (importedSetIds.length) lines.push(`→ Saved as environment variables: ${importedSetIds.map(id => `"${finalSets.find(x => x.id === id)?.name}"`).join(', ')} — choose one for a collection with its ▾ or in Environment variables (optional)`)

    showNotice(failed === files.length ? 'error' : 'ok', lines)
  }

  // 📎 on a collection: pick the folder containing Postman's relative file paths
  const linkFiles = (colId, fileList) => {
    const col = collections.find(c => c.id === colId)
    if (!col) return
    const { collection, linked, missing } = linkPostmanFiles(col, fileList)
    setCollections(cs => cs.map(c => (c.id === colId ? collection : c)))
    showNotice(linked ? 'ok' : 'error', [
      linked ? `✓ Linked ${linked} file field(s) in "${col.name}"` : `✗ No matching files found in the selected folder`,
      ...(missing.length ? [`⚠ Still missing: ${missing.join(', ')} — pick the folder that contains them`] : []),
    ])
  }

  // ── History load ─────────────────────────────────────────────────────────────
  const loadFromHistory = (h) => {
    if (!h) return
    if (h.reqId && findReqById(h.reqId)) { openTab(h.reqId); return }
    // the request was deleted: restore it -- from the newest copy History kept
    // for it (older entries may not carry one), else from its method and URL
    const snap = h.snap || history.find(x => x.reqId === h.reqId && x.snap)?.snap
    const id = restoreRequest({ id: h.reqId, colId: h.colId, snap, method: h.method, url: h.url })
    openTab(id)
  }

  // ── Send request ─────────────────────────────────────────────────────────────
  // Resolves {{variables}} the same way RequestEditor.jsx and InlineCsvRunner.jsx
  // already do for the URL/params -- previously this was the ONE place in the
  // app that skipped resolution entirely for headers, auth (all three types),
  // and the body, so a literal "{{token}}" (or any other {{var}}) went out over
  // the wire unresolved instead of being substituted with its real value.
  // Shared resolver (helpers.js): environment in use, then collection vars,
  // empty values fall through; supports {{base-url}} / {{api.key}} names and
  // Postman dynamic vars like {{$guid}}.
  const resolve = (s) => resolveTemplate(s, envVars, activeCol?.vars)
  // the player's DRM panel fills {{variables}} in licence headers / URL with this
  if (typeof window !== 'undefined') window.__apmResolve = resolve

  const sendReq = async (url, timeoutMs = 30000) => {
    if (!activeReq || !url.trim()) return
    // Everything below uses reqId/activeReq captured NOW, so switching tabs
    // while this is in flight can't send the result to the wrong tab.
    const reqId = activeId
    if (loadingIds.has(reqId)) return
    setLoadingFor(reqId, true); const t0 = Date.now()
    // each request gets its own cancel handle, so cancelling one never
    // touches another request (or a CSV run) going at the same time
    const cancelKey = `${reqId}:${t0}`
    const browserAbort = new AbortController()
    cancelHandles.current.set(reqId, { key: cancelKey, abort: browserAbort })
    try {
      const hdrs = {}
      const auth = activeReq.auth
      // A plain 'authorization' header and the dedicated Auth tab are two
      // different sources for the exact same thing. Since hdrs is a plain
      // object keyed by the literal string, 'authorization' (lowercase,
      // from a manually-typed or imported header) and 'Authorization'
      // (from the auth.token logic below) are two DIFFERENT keys in the
      // same object -- neither overwrites the other, so both survive into
      // the final request as separate headers. Whenever the Auth tab is
      // actually configured (auth.type !== 'none'), it takes precedence --
      // any plain header also named authorization gets skipped here rather
      // than sent alongside it.
      activeReq.headers.filter(h => h.enabled && h.key && !(auth.type !== 'none' && h.key.toLowerCase() === 'authorization')).forEach(h => { hdrs[h.key] = resolve(h.value) })
      if (auth.type === 'bearer' && auth.token)    hdrs['Authorization'] = `Bearer ${resolve(auth.token)}`
      if (auth.type === 'basic'  && auth.username)  hdrs['Authorization'] = `Basic ${btoa(`${resolve(auth.username)}:${resolve(auth.password)}`)}`
      if (auth.type === 'apikey' && auth.key && auth.in === 'header') hdrs[resolve(auth.key)] = resolve(auth.value)

      let body = undefined
      let multipartParts = undefined
      if (!['GET', 'HEAD'].includes(activeReq.method) && activeReq.bodyType !== 'none') {
        if (activeReq.bodyType === 'form') {
          // This app's FORM body tab reads/writes activeReq.formFields --
          // a dedicated array, separate from activeReq.params (which is
          // query-string params only). These two used to be the same
          // array, which both silently duplicated form fields into the
          // Params tab AND meant nothing here ever built a real body for
          // a form-type request at all.
          const formPairs = (activeReq.formFields || [])
            .filter(p => p.enabled && p.key)
            .map(p => `${encodeURIComponent(resolve(p.key))}=${encodeURIComponent(resolve(p.value))}`)
          if (formPairs.length) {
            body = formPairs.join('&')
            if (!Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/x-www-form-urlencoded'
          }
        } else if (activeReq.bodyType === 'multipart') {
          // Imported from Postman with a relative path that was never linked:
          // sending would silently drop the file, so stop with a clear message.
          const unlinked = (activeReq.multipartFields || []).filter(f => f.enabled && f.key && f.type === 'file' && !f.filePath && f.postmanSrc)
          if (unlinked.length) {
            throw new Error(`File not linked: ${unlinked.map(f => `${f.key} → ${f.postmanSrc}`).join(', ')}. Click 📎 on the collection and pick the folder containing it, or choose the file in Body → Multipart.`)
          }
          // Real multipart/form-data needs each file's actual bytes,
          // which only the Node.js main process can read (the renderer
          // only has the local path Electron attached to the picked
          // File object -- see MultipartEditor.jsx). Sent as a
          // structured parts list rather than a pre-built string body,
          // so main.js's handler can stream each file from disk and
          // construct the real multipart body (with a boundary it
          // generates itself) at send time. A file field with nothing
          // chosen yet is skipped rather than sent as a broken/empty
          // part -- silently sending nothing for it would be just as
          // wrong, but this at least doesn't produce a malformed part
          // that could confuse the receiving server.
          multipartParts = (activeReq.multipartFields || [])
            .filter(f => f.enabled && f.key && (f.type === 'file' ? f.filePath : true))
            .map(f => f.type === 'file'
              ? { name: resolve(f.key), isFile: true, filePath: f.filePath, fileName: f.fileName || f.filePath.split(/[\\/]/).pop() }
              : { name: resolve(f.key), isFile: false, value: resolve(f.value) }
            )
          // Deliberately NOT setting Content-Type here -- a genuine
          // multipart/form-data header must include a boundary value
          // that has to exactly match the one actually used to
          // separate the parts, which only the encoder building the
          // real body (in main.js) can generate. Left for that code to
          // set correctly instead of guessing a boundary-less or
          // mismatched one here.
        } else if (activeReq.body) {
          if (activeReq.bodyType === 'json' && !Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/json'
          body = resolve(activeReq.body)
        }
      }

      // Electron routes through the Node.js MAIN PROCESS (see
      // send-http-request in electron/main.js), not the renderer's own
      // fetch() -- Node's fetch (Electron 28 bundles Node 18+, which has
      // it via undici) has NONE of a browser's forbidden-header
      // restrictions. Verified directly against a local test server:
      // Node's fetch successfully sent custom Origin/Referer headers
      // with zero restriction, where a browser's fetch() silently
      // strips/overrides both no matter what's set here -- that's what
      // previously required translating them to x-override-origin/
      // x-override-referer for onBeforeSendHeaders to promote at the
      // network layer. With the request originating from Node instead,
      // that whole dance is gone; Origin/Referer just go through as
      // ordinary headers. (Credential-stripping from the URL still
      // happens -- in main.js's handler now -- since that's a WHATWG
      // fetch-spec rule undici enforces too, not a browser-specific one.)
      //
      // Outside Electron (browser/non-Electron builds), there's no main
      // process to hand this to at all, so that path still goes through
      // the external proxy backend instead.
      let data, netMs = null
      let tempFilePath = null
      let ipcTrueLength = null
      if (window.electronAPI?.isElectron) {
        const result = await window.electronAPI.sendRequest({ url, method: activeReq.method, headers: hdrs, body: body || undefined, multipartParts: multipartParts || undefined, timeoutMs, cancelKey })
        if (result.networkError) {
          throw new Error(`${result.message}${result.code ? ` (${result.code})` : ''}`)
        }
        if (typeof result.durationMs === 'number') netMs = result.durationMs
        data = { status: result.status, status_text: result.statusText, headers: result.headers, body: result.body, size: (result.ipcTruncated ? result.fullLength : result.body.length) + ' B', cookies: [] }
        if (result.ipcTruncated) {
          // The main process already capped what it sent through IPC and
          // wrote the TRUE full body to a temp file instead -- result.body
          // here is only the first slice of it, not the whole thing.
          tempFilePath = result.tempFilePath
          ipcTrueLength = result.fullLength
        }
      } else {
        const apiUrl = getApiUrl()
        if (!apiUrl) {
          throw new Error('Backend URL not configured. Open Backend Settings (🔗 icon) and set your backend URL before sending requests.')
        }
        const resp = await fetch(apiUrl + '/proxy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, method: activeReq.method, headers: hdrs, body }), signal: AbortSignal.any ? AbortSignal.any([AbortSignal.timeout(timeoutMs), browserAbort.signal]) : AbortSignal.timeout(timeoutMs) })
        data = await resp.json()
      }
      const ms = netMs ?? (Date.now() - t0)   // the API's own time when the desktop app measured it
      // See truncateResponseBody in helpers.js -- a response body of
      // unbounded size getting fully JSON.parse'd AND tree-rendered (one
      // component per key/array item) is what actually crashes/freezes
      // the renderer on a genuinely large real-world response (a large
      // catalog feed, for example), not the fetch itself. Capped here,
      // the single point where both the Electron-direct and proxy
      // branches above converge, rather than duplicating this in both.
      const { body: cappedBody, truncated, originalLength } = truncateResponseBody(data.body || '')
      // If the main process ALREADY had to cap the IPC transfer (a
      // genuinely huge response), that's the authoritative signal this
      // is truncated and how large it really is -- not the display-level
      // 3MB cap's own originalLength, which would only reflect the
      // already-capped 20MB slice, not the true 115MB.
      const isTruncated = truncated || !!tempFilePath
      const trueOriginalLength = tempFilePath ? ipcTrueLength : originalLength
      // fullBody is ONLY ever used to build a download Blob in
      // ResponseViewer.jsx -- never rendered as JSX text. Holding a large
      // string in memory doesn't crash anything by itself; it's turning
      // it into thousands of DOM nodes (or JSON.parse+tree-walking it)
      // that does. Only kept when actually truncated, so a normal-sized
      // response isn't held in memory twice for no reason. NEVER set
      // when tempFilePath exists -- data.body in that case is only a
      // 20MB slice, not the true full body; storing it as "fullBody"
      // would silently make Download/tree-parse/pagination operate on
      // an incomplete copy without any indication anything was missing.
      setResponses(r => ({ ...r, [reqId]: { elapsed: ms, status: data.status, statusText: data.status_text, headers: data.headers || {}, body: cappedBody, truncated: isTruncated, originalLength: trueOriginalLength, fullBody: (truncated && !tempFilePath) ? (data.body || '') : undefined, fullBodyTempFile: tempFilePath, size: data.size, cookies: data.cookies || [], _req: { url, method: activeReq.method, headers: hdrs, body } } }))
      const snap = snapshotRequest(activeReq), colId = findColByReqId(reqId)?.id
      setHistory(h => [
        { method: activeReq.method, url, status: data.status, time: new Date().toLocaleTimeString(), ts: Date.now(), reqId, colId, snap },
        // keep only the newest copy of each request, so History stays small
        ...h.slice(0, 999).map(x => (x.reqId === reqId && x.snap ? (({ snap: _s, ...rest }) => rest)(x) : x)),
      ])

      // Apply this request's own 🔗 Extract rules against the response --
      // previously this only ever happened inside CollectionRunner.jsx's own
      // sequence-running logic, meaning a single manual "Send" click (the
      // normal way to use this app one request at a time, not exclusively
      // via Collection Runner) never captured anything, no matter how many
      // extraction rules were configured. A simple dot-path lookup (e.g.
      // "access_token" or "data.user.id"), matching the placeholder text
      // already shown in ExtractEditor.jsx.
      if (data.status >= 200 && data.status < 300 && activeReq.extract?.length) {
        try {
          const parsedBody = JSON.parse(cappedBody)
          const colId = activeCol?.id
          if (colId) {
            const updates = {}
            activeReq.extract.forEach(rule => {
              if (!rule.path || !rule.varName) return
              const value = rule.path.split('.').reduce((obj, key) => obj?.[key], parsedBody)
              if (value !== undefined) updates[rule.varName] = String(value)
            })
            if (Object.keys(updates).length) {
              setVars(colId, updates)   // env in use if it defines the var, else collection
            }
          }
        } catch { /* response body wasn't JSON -- nothing to extract, not an error */ }
      }
    } catch (e) {
      const cancelled = browserAbort.signal.aborted || /^Cancelled/.test(e.message || '')
      const message = cancelled ? 'Request cancelled.'
        : e.name === 'TimeoutError'
        ? `Request timed out after ${timeoutMs / 1000}s (see the ⏱ timeout setting)`
        : e.message
      setResponses(r => ({ ...r, [reqId]: { elapsed: Date.now() - t0, status: 0, statusText: cancelled ? 'Cancelled' : 'Error', headers: {}, body: message, size: '—', cookies: [] } }))
    } finally {
      if (cancelHandles.current.get(reqId)?.key === cancelKey) cancelHandles.current.delete(reqId)
      setLoadingFor(reqId, false)
    }
  }
  // Cancel this request's own in-flight Send (other tabs keep going)
  const cancelReq = (reqId = activeId) => {
    const h = cancelHandles.current.get(reqId)
    if (!h) return
    h.abort.abort()
    window.electronAPI?.cancelRequest?.(h.key)
  }

  // ── Env selector: pills for 1-2 environments, a dropdown for more ────────
  const envColCount = (id) => collections.filter(c => c.envId === id).length
  const activeEnvObj = envs.find(e => e.id === activeEnv) || null
  const confirmDeleteEnv = (e) => {
    const n = envColCount(e.id)
    if (window.confirm(`Delete environment "${e.name}"?${n ? `\n\n${n} collection(s) in it will move to "All" (not deleted).` : ''}`)) deleteEnv(e.id)
  }

  // ── Variable sets ─────────────────────────────────────────────────────────
  const varCount = (x) => (x?.vars || []).filter(v => v.key).length
  const setUsers = (id) => collections.filter(c => c.varSetId === id).map(c => c.name)
  const openVarSets = (id) => setVarSetPanelId(id ?? varSets[0]?.id ?? null)
  const addVarSet = () => { const x = normalizeEnv({ id: uid(), name: `Environment variables ${varSets.length + 1}`, vars: [] }); setVarSets(vs => [...vs, x]); setVarSetPanelId(x.id) }
  const duplicateVarSet = (id) => {
    const src = setById(id); if (!src) return
    const copy = normalizeEnv({ id: uid(), name: `${src.name} copy`, vars: (src.vars || []).filter(v => v.key).map(v => ({ ...v, id: uid() })) })
    setVarSets(vs => [...vs, copy]); setVarSetPanelId(copy.id)
  }
  const deleteVarSet = (id) => {
    const x = setById(id); if (!x) return
    const users = setUsers(id)
    if (!window.confirm(`Delete environment variables "${x.name}" (${varCount(x)} variables)?${users.length ? `\n\nUsed by: ${users.join(', ')} — they'll fall back to their own collection variables.` : ''}`)) return
    setVarSets(vs => vs.filter(v => v.id !== id))
    setCollections(cs => cs.map(c => (c.varSetId === id ? { ...c, varSetId: null } : c)))
    setVarSetPanelId(varSets.find(v => v.id !== id)?.id || null)
  }

  // ── Render ───────────────────────────────────────────────────────────────────
  return (
    <Box h="100vh" bg={C.bg} fontFamily="'Inter','Space Grotesk',sans-serif" color={C.text} display="flex" flexDirection="column" overflow="hidden">

      {/* ── Topbar (Concept A): logo · search · environment · + New request ── */}
      <Flex h="54px" bg="#0E1020" color="#E7E8F3" borderBottom="1px solid #1F2240" align="center" px={narrowWin ? 2 : 4} gap={narrowWin ? 2 : 3} flexShrink={0} minW={0}>

        {/* Logo */}
        <Flex align="center" gap={2.5} flexShrink={0} minW={narrowWin ? undefined : '170px'}>
          {/* the app's logo (same artwork as the small app icon: public/favicon.svg) */}
          <img src="./favicon.svg" width="30" height="30" alt="" style={{ display: 'block', borderRadius: '7px' }} />
          {!narrowWin && <Text fontSize="15px" fontWeight={700} color="#fff">API Market</Text>}
        </Flex>

        {/* Search requests across every collection (Ctrl K) */}
        <GlobalSearch collections={collections} compact={narrowWin} onOpen={S('top.onSearchOpen', (id) => {
          const col = findColByReqId(id)
          if (activeEnv && col && col.envId !== activeEnv) setActiveEnv(null)   // it's in another environment: show all
          openTab(id)
        })} />

        {/* Tools: one click each (they used to be inside the rail's Tools menu) */}
        <Flex gap={1} flexShrink={0} role="toolbar" aria-label="Tools">
          {[
            { key: 'id', label: 'ID extractor', tip: 'ID / Title extractor — paste text, get clean IDs', active: showIdTool, onClick: () => setShowIdTool(v => !v),
              d: 'M4 7V5a1 1 0 0 1 1-1h2M17 4h2a1 1 0 0 1 1 1v2M20 17v2a1 1 0 0 1-1 1h-2M7 20H5a1 1 0 0 1-1-1v-2M8 9h8M8 12h8M8 15h5' },
            { key: 'format', label: 'Formatter', tip: 'JSON formatter — format, minify, find errors', active: currentView === 'format', onClick: () => setCurrentView(v => (v === 'format' ? 'request' : 'format')),
              d: 'M8 4c-2 0-3 1-3 3v2c0 1.5-1 2-2 3 1 1 2 1.5 2 3v2c0 2 1 3 3 3M16 4c2 0 3 1 3 3v2c0 1.5 1 2 2 3-1 1-2 1.5-2 3v2c0 2-1 3-3 3' },
            { key: 'compare', label: 'Compare', tip: 'JSON comparator — see the differences between two JSONs', active: currentView === 'compare', onClick: () => setCurrentView(v => (v === 'compare' ? 'request' : 'compare')),
              d: 'M7 4v16M17 4v16M3 8l4-4 4 4M13 16l4 4 4-4' },
            { key: 'schema', label: 'Schema', tip: 'Schema validator — check a JSON against a schema', active: currentView === 'schema', onClick: () => setCurrentView(v => (v === 'schema' ? 'request' : 'schema')),
              d: 'M9 12l2 2 4-4M12 3l8 3v6c0 4.5-3.4 8.3-8 9-4.6-.7-8-4.5-8-9V6z' },
            { key: 'player', label: 'Player', tip: 'Player — play a DASH / HLS / video URL (DRM in Edge / Chrome / Safari)', active: currentView === 'player', onClick: () => setCurrentView(v => (v === 'player' ? 'request' : 'player')),
              d: 'M4 5a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2zM10 8.5v7l5.5-3.5z' },
          ].map(t => (
            <Tooltip key={t.key} label={t.active && t.key !== 'id' ? `${t.tip} (click again to go back)` : t.tip} hasArrow openDelay={300} fontSize="11px">
              <Button onClick={t.onClick} aria-label={t.label} aria-pressed={t.active} h="36px" px={narrowWin ? 2 : 3} minW="36px" borderRadius="9px"
                fontSize="13px" fontWeight={t.active ? 700 : 500} borderWidth="1px"
                borderColor={t.active ? C.pu : '#2A2E4A'} bg={t.active ? 'rgba(124,106,247,0.28)' : 'transparent'} color={t.active ? '#fff' : '#C9CCE3'}
                _hover={{ bg: t.active ? 'rgba(124,106,247,0.34)' : 'rgba(255,255,255,0.06)', color: '#fff' }}
                leftIcon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={t.d} /></svg>}
                iconSpacing={wideWin ? 1.5 : 0}>
                {wideWin ? t.label : null}
              </Button>
            </Tooltip>
          ))}
        </Flex>

        <Box flex={1} minW={0} />

        {/* ── Environment (filters collections) ── */}
        <Flex align="center" gap={1.5}>
          {/* Environment pill: always a dropdown (filters which collections show) */}
          {(
            <Menu placement="bottom-end" isLazy returnFocusOnClose={false} onClose={() => setEnvSearch('')}>
              {/* returnFocusOnClose=false: otherwise the closing menu pulls focus
                  back to itself, and the "New environment" name box would blur
                  (and close) before you could type in it. */}
              <MenuButton
                as={Button} size="sm" h="36px" px={3} borderRadius="9px" fontWeight={500} maxW="260px"
                borderWidth="1px" borderColor="#2A2E4A" bg="#1A1D33" color="#E7E8F3"
                _hover={{ bg: '#22253F' }} _active={{ bg: '#22253F' }}
                title={activeEnvObj ? `${activeEnvObj.name} — ${envColCount(activeEnvObj.id)} collection(s)` : 'Showing all collections'}
              >
                <Flex align="center" gap={2} minW={0}>
                  <Box w="8px" h="8px" borderRadius="50%" bg={activeEnvObj ? '#34D399' : '#8C91B5'} flexShrink={0} />
                  {!narrowWin && <Text as="span" fontSize="12px" color="#8C91B5">Environment:</Text>}
                  <Text as="span" fontSize="13px" fontWeight={700} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
                    {activeEnvObj ? activeEnvObj.name : 'All'}
                  </Text>
                  <Text as="span" fontSize="10px" opacity={0.7}>▾</Text>
                </Flex>
              </MenuButton>
              <MenuList minW="260px" maxW="340px" py={1} zIndex={500} color="#1a1a2e" boxShadow="0 8px 30px rgba(0,0,0,0.15)" borderColor={C.border}>
                {envs.length > 6 && (
                  <Box px={2.5} pb={1.5} pt={0.5}>
                    <Input
                      autoFocus size="xs" borderRadius="6px" placeholder={`Search ${envs.length} environments…`}
                      value={envSearch} onChange={e => setEnvSearch(e.target.value)}
                      onKeyDown={e => { if (e.key !== 'Escape') e.stopPropagation() }}
                    />
                  </Box>
                )}
                <MenuItem onClick={() => setActiveEnv(null)} fontSize="12px" py={1.5}>
                  <Box w="16px" color={C.pu}>{!activeEnv ? '✓' : ''}</Box>
                  <Text flex={1} fontWeight={!activeEnv ? 700 : 500}>All environments</Text>
                  <Text fontSize="10px" color="#94a3b8">{collections.length} col</Text>
                </MenuItem>
                <MenuDivider my={1} />
                <Box maxH="320px" overflowY="auto">
                  {envs
                    .filter(e => !envSearch.trim() || e.name.toLowerCase().includes(envSearch.trim().toLowerCase()))
                    .map(e => (
                      editingEnvId === e.id ? (
                        <Flex key={e.id} align="center" px={3} py={1.5} gap={0}>
                          <Box w="16px" color={C.pu} flexShrink={0}>{activeEnv === e.id ? '✓' : ''}</Box>
                          <EditableText
                            value={e.name} editing onEditingChange={v => { if (!v) setEditingEnvId(null) }}
                            onSave={name => renameEnv(e.id, name)}
                          />
                        </Flex>
                      ) : (
                      <MenuItem key={e.id} onClick={() => setActiveEnv(e.id)} fontSize="12px" py={1.5}
                        bg={activeEnv === e.id ? 'rgba(124,106,247,0.06)' : undefined}>
                        <Box w="16px" color={C.pu} flexShrink={0}>{activeEnv === e.id ? '✓' : ''}</Box>
                        <Text flex={1} minW={0} fontWeight={activeEnv === e.id ? 700 : 500} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{e.name}</Text>
                        <Text fontSize="10px" color="#94a3b8" mr={1}>{envColCount(e.id)} col</Text>
                        <IconButton
                          as="span" aria-label={`Rename ${e.name}`} title="Rename environment"
                          icon={<span>✎</span>} size="xs" variant="ghost" color="#94a3b8" fontSize="11px" minW="22px" h="22px"
                          _hover={{ color: C.pu, bg: 'rgba(124,106,247,0.08)' }}
                          onClick={ev => { ev.stopPropagation(); setEditingEnvId(e.id) }}
                        />
                        <IconButton
                          as="span" aria-label={`Delete ${e.name}`} title="Delete environment"
                          icon={<span>✕</span>} size="xs" variant="ghost" color="#cbd5e1" fontSize="10px" minW="22px" h="22px"
                          _hover={{ color: C.red, bg: 'rgba(220,38,38,0.08)' }}
                          onClick={ev => { ev.stopPropagation(); confirmDeleteEnv(e) }}
                        />
                      </MenuItem>
                      )
                    ))}
                  {envSearch.trim() && !envs.some(e => e.name.toLowerCase().includes(envSearch.trim().toLowerCase())) && (
                    <Text px={3} py={2} fontSize="11px" color="#94a3b8">No environment matches "{envSearch}"</Text>
                  )}
                </Box>
                <MenuDivider my={1} />
                <MenuItem onClick={() => setTimeout(() => setCreatingEnv(true), 0)} fontSize="12px" py={1.5} color="#64748b">
                  +&nbsp; New environment
                </MenuItem>
                <MenuItem onClick={() => importRef.current?.click()} fontSize="12px" py={1.5} color="#64748b">
                  ↑&nbsp; Import Postman environment
                </MenuItem>
              </MenuList>
            </Menu>
          )}

          {/* Inline new env input */}
          {creatingEnv ? (
            <Input
              ref={newEnvInputRef}
              value={newEnvName}
              onChange={e => setNewEnvName(e.target.value)}
              onBlur={confirmNewEnv}
              onKeyDown={e => { if (e.key === 'Enter') confirmNewEnv(); if (e.key === 'Escape') { setCreatingEnv(false); setNewEnvName('') } }}
              placeholder="Environment name…"
              w="150px" size="xs" borderRadius="7px" borderWidth="1.5px" borderColor={C.pu} color="#fff" bg="#1A1D33"
            />
          ) : null}
        </Flex>

        {/* + New request */}
        <Button onClick={requestNewReq} h="36px" px={narrowWin ? 3 : 4} borderRadius="9px" fontWeight={600} fontSize="13px" flexShrink={0}
          aria-label="New request" bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }}>
          {narrowWin ? '+ New' : '+ New request'}
        </Button>
      </Flex>

      {/* ── Main layout ── */}
      <Flex flex={1} overflow="hidden" position="relative" minW={0}>
        {railOpen ? (
        <IconRail
          onHide={() => setRailOpen(false)}
          items={[
            { key: 'collections', label: sidebarOpen ? 'Collections (click to hide)' : 'Collections', icon: 'collections', active: sidebarOpen, onClick: () => setSidebarOpen(o => !o) },
            { key: 'history', label: 'History', icon: 'history', active: showHist, onClick: () => setShowHist(v => !v) },
            { key: 'env', label: 'Environment variables', icon: 'env', active: varSetPanelId !== undefined, onClick: () => (varSetPanelId !== undefined ? setVarSetPanelId(undefined) : openVarSets()) },
          ]}
          settings={[
            { key: 'net', label: 'Network log', hint: 'every request sent', active: showNetworkLog, onClick: () => setShowNetworkLog(v => !v) },
            { key: 'keep', label: 'Keep history…', hint: `${keepDays ? keepDays + ' days' : 'forever'}`, onClick: () => setShowHist(true) },
            // the browser build sends requests through a backend proxy; the desktop app doesn't need one
            ...(!window.electronAPI?.isElectron ? ['-',
              { key: 'backend', label: 'Backend server…', hint: 'proxy URL', active: showBackend, onClick: () => setShowBackend(true) },
              { key: 'health', label: 'Health check', hint: 'is the backend up?', active: showHealth, onClick: () => setShowHealth(true) },
            ] : []),
          ]}
        />
        ) : (
          /* icon bar hidden: a thin strip to bring it back */
          <Tooltip label="Show icon bar (Ctrl+Shift+B)" placement="right" hasArrow openDelay={250} fontSize="11px">
            <Box as="button" type="button" onClick={() => setRailOpen(true)} aria-label="Show icon bar"
              w="14px" flexShrink={0} bg="#0E1020" borderRight="1px solid #1F2240" color="#5E6390"
              display="flex" alignItems="center" justifyContent="center" _hover={{ bg: '#1A1D33', color: '#fff' }} transition="all .12s">
              <svg width="10" height="10" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="12" cy="5" r="2.2" /><circle cx="12" cy="12" r="2.2" /><circle cx="12" cy="19" r="2.2" /></svg>
            </Box>
          </Tooltip>
        )}
        <Input ref={importRef} type="file" multiple accept=".json,.yaml,.yml,.txt,.sh,.curl,.ps1,.bat,.cmd,application/json,application/yaml,application/x-yaml,text/yaml,text/plain" display="none" onChange={handleImport} />
        {importNotice && (
          <Box position="fixed" bottom={4} left={`${(railOpen ? 58 : 14) + (sidebarOpen && !tinyWin ? sidebarW : 22) + 20}px`} right={tinyWin ? '16px' : undefined} zIndex={300} maxW="640px" maxH="45vh" overflowY="auto"
            bg={importNotice.kind === 'error' ? '#fef2f2' : '#fff'} borderWidth="1px"
            borderColor={importNotice.kind === 'error' ? 'rgba(220,38,38,0.3)' : C.border}
            borderRadius="10px" px={3.5} py={2.5} fontSize="12px" boxShadow="0 6px 24px rgba(0,0,0,0.12)">
            <Flex justify="space-between" align="center" mb={1}>
              <Text fontWeight={700} color={importNotice.kind === 'error' ? C.red : C.text}>{importNotice.kind === 'error' ? 'Import failed' : 'Import'}</Text>
              <IconButton aria-label="Close" icon={<span>✕</span>} onClick={() => setImportNotice(null)} size="xs" variant="ghost" color="#94a3b8" />
            </Flex>
            {importNotice.lines.map((l, i) => (
              <Text key={i} fontFamily={C.mono} fontSize="11px" whiteSpace="pre-wrap" py="1px"
                color={l.startsWith('✗') ? C.red : l.startsWith('⚠') ? C.amber : l.startsWith('✓') ? C.green : C.muted}>{l}</Text>
            ))}
          </Box>
        )}

        {/* panel hidden: a slim handle to open it again */}
        {!sidebarOpen && (
          <Tooltip label="Show collections (Ctrl+B)" placement="right" hasArrow openDelay={250} fontSize="11px">
            <Box as="button" type="button" onClick={() => setSidebarOpen(true)} aria-label="Show collections panel"
              w="22px" flexShrink={0} bg="#13152A" borderRight="1px solid #23264A" color="#8C91B5"
              display="flex" alignItems="center" justifyContent="center" _hover={{ bg: '#1A1D33', color: '#fff' }} transition="all .12s">
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m6 6 6 6-6 6M13 6l6 6-6 6" /></svg>
            </Box>
          </Tooltip>
        )}
        {sidebarOpen && tinyWin && (
          <Box position="absolute" inset={0} bg="rgba(0,0,0,0.25)" zIndex={40} onClick={() => setSidebarOpen(false)} aria-hidden />
        )}
        {sidebarOpen && (
        <Box
          display="flex" flexShrink={0}
          {...(tinyWin ? { position: 'absolute', top: 0, left: 0, bottom: 0, zIndex: 41, boxShadow: '4px 0 24px rgba(0,0,0,0.18)', bg: '#f8f8fc' } : {})}
        >
        <Sidebar
          width={sidebarW}
          collections={visibleCollections}
          allCollections={collections}
          activeId={activeId}
          activeEnv={activeEnv}
          envs={envs}
          onAssignEnv={S('sb.onAssignEnv', (colId, envId) => setCollections(cs => cs.map(c => (c.id === colId ? { ...c, envId } : c))))}
          varSets={varSets}
          onAssignVarSet={S('sb.onAssignVarSet', (colId, varSetId) => setCollections(cs => cs.map(c => (c.id === colId ? { ...c, varSetId } : c))))}
          onManageVarSets={S('sb.onManageVarSets', (id) => openVarSets(id))}
          onEditCollectionVars={S('sb.onEditCollectionVars', (id) => setColVarsId(id))}
          onHide={S('sb.onHide', () => setSidebarOpen(false))}
          onSelect={S('sb.onSelect', (id) => { openTab(id); if (tinyWin) setSidebarOpen(false) })}
          onNew={S('sb.onNew', newReq)}
          onNewCollection={S('sb.onNewCollection', addCollection)}
          onDeleteRequest={S('sb.onDeleteRequest', deleteReq)}
          onRenameCollection={S('sb.onRenameCollection', (id, name) => setCollections(cs => cs.map(c => c.id === id ? { ...c, name } : c)))}
          onDeleteCollection={S('sb.onDeleteCollection', (id) => setCollections(cs => cs.filter(c => c.id !== id)))}
          onImport={S('sb.onImport', () => importRef.current?.click())}
          onRun={S('sb.onRun', (id) => setRunnerColId(id))}
          onExport={S('sb.onExport', exportCollection)}
          onNewFolder={S('sb.onNewFolder', addFolder)}
          onRenameFolder={S('sb.onRenameFolder', renameFolder)}
          onDeleteFolder={S('sb.onDeleteFolder', deleteFolder)}
          onLinkFiles={S('sb.onLinkFiles', linkFiles)}
          onRenameRequest={S('sb.onRenameRequest', (colId, reqId, name) => renameReq(reqId, name))}
          onMoveRequest={S('sb.onMoveRequest', moveRequest)}
          onMoveCollection={S('sb.onMoveCollection', moveCollection)}
          onRenameEnv={S('sb.onRenameEnv', renameEnv)}
          onRenameVarSet={S('sb.onRenameVarSet', (id, name) => setVarSets(vs => vs.map(x => (x.id === id ? { ...x, name } : x))))}
          renamingReqId={renamingReqId}
          onRenamingDone={S('sb.onRenamingDone', () => setRenamingReqId(null))}
        />
        {/* drag handle: resize the sidebar */}
        <Box
          role="separator" aria-orientation="vertical" aria-label="Resize sidebar"
          title="Drag to resize · double-click to reset"
          onPointerDown={startSidebarResize}
          onDoubleClick={() => setSidebarWPref(null)}
          w="6px" ml="-3px" mr="-3px" flexShrink={0} cursor="col-resize" zIndex={5} position="relative"
          bg={resizingSidebar ? 'rgba(124,106,247,0.35)' : 'transparent'}
          _hover={{ bg: 'rgba(124,106,247,0.25)' }} transition="background .15s"
        />
        </Box>
        )}
        {/* stop text selection / iframe stealing the pointer while dragging */}
        {resizingSidebar && <Box position="fixed" inset={0} zIndex={1000} cursor="col-resize" />}

        {/* Tool pages stay mounted once opened (hidden when not shown), so
            switching back is instant and keeps whatever you typed there. */}
        {(visitedViews.has('schema') || currentView === 'schema') && (
          <Flex display={currentView === 'schema' ? 'flex' : 'none'} direction="column" flex={1} minW={0} overflow="hidden">
            <ToolBackBar title="Schema validator" onBack={() => setCurrentView('request')} />
            <Flex flex={1} minH={0} minW={0} overflow="hidden"><Suspense fallback={<PageLoading />}><SchemaValidatorPage /></Suspense></Flex>
          </Flex>
        )}
        {(visitedViews.has('compare') || currentView === 'compare') && (
          <Flex display={currentView === 'compare' ? 'flex' : 'none'} direction="column" flex={1} minW={0} overflow="hidden">
            <ToolBackBar title="JSON compare" onBack={() => setCurrentView('request')} />
            <Flex flex={1} minH={0} minW={0} overflow="hidden"><Suspense fallback={<PageLoading />}><JsonComparatorPage /></Suspense></Flex>
          </Flex>
        )}
        {(visitedViews.has('player') || currentView === 'player') && (
          <Flex display={currentView === 'player' ? 'flex' : 'none'} direction="column" flex={1} minW={0} overflow="hidden">
            <ToolBackBar title="Player" onBack={() => setCurrentView('request')} />
            <Flex flex={1} minH={0} minW={0} overflow="hidden"><Suspense fallback={<PageLoading />}>
              <PlayerPage getRequestHeaders={() => {
                // the open request's enabled headers, with {{variables}} filled in
                const out = {}
                ;(activeReq?.headers || []).forEach(h => { if (h && h.enabled !== false && h.key) out[resolve(h.key)] = resolve(h.value ?? '') })
                return out
              }} />
            </Suspense></Flex>
          </Flex>
        )}
        {(visitedViews.has('format') || currentView === 'format') && (
          <Flex display={currentView === 'format' ? 'flex' : 'none'} direction="column" flex={1} minW={0} overflow="hidden">
            <ToolBackBar title="JSON formatter" onBack={() => setCurrentView('request')} />
            <Flex flex={1} minH={0} minW={0} overflow="hidden"><Suspense fallback={<PageLoading />}><JsonFormatterPage /></Suspense></Flex>
          </Flex>
        )}
        {/* The request area is NEVER unmounted by opening a tool page -- it
            holds the open CSV runners, and unmounting it used to stop every
            run in progress and throw its results away. */}
        <Flex display={currentView === 'request' ? 'flex' : 'none'} flex={1} minW={0} overflow="hidden">
        {/* Always mounted, hidden when no request is selected: removing it
            would stop the CSV runs inside it (e.g. on switching to an empty
            environment). */}
          <Flex display={activeReq ? 'flex' : 'none'} direction="column" flex={1} minW={0} overflow="hidden" bg="#F4F5FA" px={narrowWin ? 2 : 4} pt={2.5} pb={narrowWin ? 2 : 3.5} gap={2.5}>
            <RequestTabs
              openTabIds={shownTabIds}
              findReqById={findReqById}   /* NOT S(): it must change when requests change so tab names update */
              activeId={activeId}
              onSelect={S('tabs.onSelect', setActiveId)}
              onClose={S('tabs.onClose', closeTab)}
              onNewRequest={S('tabs.onNewRequest', requestNewReq)}
              onRename={S('tabs.onRename', renameReq)}
              onReorder={S('tabs.onReorder', ids => setOpenTabIds(ids))}
              onCloseMany={S('tabs.onCloseMany', closeTabs)}
            />
            <ResizablePanes
            maximizeBottom={openCsvIds.has(activeId) && !minCsvIds.has(activeId) && maxCsvIds.has(activeId)}
            top={activeReq ? (
              <RequestEditor
                request={activeReq}
                onUpdate={S('ed.onUpdate', updateReq)}
                onSend={S('ed.onSend', (...args) => {
                  // Send and the CSV runner are independent: a single Send never
                  // touches the run. If the runner is covering the response area,
                  // tuck it into its slim bar (it keeps running) so this request's
                  // response is visible; "Show" on the bar brings it back.
                  if (openCsvIds.has(activeId) && !minCsvIds.has(activeId)) setInSet(setMinCsvIds, activeId, true)
                  return sendReq(...args)
                })}
                loading={loading}
                onCancel={S('ed.onCancel', () => cancelReq(activeId))}
                envVars={envVars}
                collectionVars={activeColVars}
                onUpdateCollectionVar={S('ed.onUpdateCollectionVar', (key, val) => setVar(activeCol?.id, key, val))}
                onOpenCsvRunner={S('ed.onOpenCsvRunner', () => {
                  // not open → open; open → minimize; minimized → bring back.
                  // Never closes, so results can't be lost by a stray click.
                  if (!openCsvIds.has(activeId)) { setInSet(setOpenCsvIds, activeId, true); setInSet(setMinCsvIds, activeId, false) }
                  else setInSet(setMinCsvIds, activeId, !minCsvIds.has(activeId))
                })}
              />
            ) : <Box />}
            bottom={
              <Box position="relative" flex={1} display="flex" overflow="hidden">
                {/* Every request that has ever had its CSV runner opened stays mounted here
                    (just hidden via CSS when not the active tab), so switching tabs and
                    coming back no longer wipes out its rows/results/progress. */}
                {[...openCsvIds].map(id => {
                  const req = findReqById(id)
                  if (!req) return null
                  const col = findColByReqId(id)
                  return (
                    <Box key={id} position="absolute" inset={0} display={id === activeId && !minCsvIds.has(id) ? 'flex' : 'none'} flexDirection="column">
                      <InlineCsvRunner
                        request={req}
                        getRequest={S('csv.getRequest', (id) => findReqById(id))}
                        colId={col?.id}
                        envVars={envVarsForCol(col)}
                        collectionVars={col?.vars || {}}
                        onClose={() => closeCsv(id)}
                        onMinimize={() => setInSet(setMinCsvIds, id, true)}
                        onStatus={st => csvStatusStore.current.set(id, st)}
                        clearSignal={csvClear[id] || 0}
                        resumeSignal={csvResume[id] || 0}
                        openRun={csvOpenRun[id] || null}
                        visible={id === activeId && !minCsvIds.has(id)}
                        maximized={maxCsvIds.has(id)}
                        onToggleMaximize={() => setMaxCsvIds(ids => { const n = new Set(ids); if (n.has(id)) n.delete(id); else n.add(id); return n })}
                      />
                    </Box>
                  )
                })}
                {(!openCsvIds.has(activeId) || minCsvIds.has(activeId)) && (
                  <Flex direction="column" flex={1} minH={0} overflow="hidden">
                    {openCsvIds.has(activeId) && (
                      <CsvMiniBar
                        store={csvStatusStore.current} id={activeId}
                        onResume={() => setCsvResume(c => ({ ...c, [activeId]: (c[activeId] || 0) + 1 }))}
                        onShow={() => setInSet(setMinCsvIds, activeId, false)}
                        onClear={() => setCsvClear(c => ({ ...c, [activeId]: (c[activeId] || 0) + 1 }))}
                        onClose={() => closeCsv(activeId)}
                      />
                    )}
                    {/* One viewer per open tab (hidden ones are display:none and,
                        being memoized, never re-render) -- so each tab keeps
                        its own search, scroll position and Body/Headers view. */}
                    <Box position="relative" flex={1} minH={0} display="flex">
                      {openTabIds.filter(id => id === activeId || responses[id] || loadingIds.has(id)).map(id => (
                        <Box key={id} position="absolute" inset={0} display={id === activeId ? 'flex' : 'none'} flexDirection="column">
                          <ResponseViewer response={responses[id]} loading={loadingIds.has(id)} elapsed={responses[id]?.elapsed} />
                        </Box>
                      ))}
                      {!openTabIds.includes(activeId) && (
                        <ResponseViewer response={responses[activeId]} loading={loading} elapsed={responses[activeId]?.elapsed} />
                      )}
                    </Box>
                  </Flex>
                )}
              </Box>
            }
          />
          </Flex>
        {!activeReq && (
          <Flex flex={1} align="center" justify="center" direction="column" gap={4} color="#cbd5e1">
            <Box fontSize="56px">⚡</Box>
            <Text fontSize="18px" fontWeight={600} color="#94a3b8">API Market</Text>
            <Text fontSize="13px" color="#cbd5e1">Create or select a request to get started</Text>
            <Button onClick={requestNewReq} px={6} py={2.5} borderRadius="10px" fontSize="13px" fontWeight={600} bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }}>+ New Request</Button>
          </Flex>
        )}
        </Flex>
      </Flex>

      {/* ── Modals ── (lazy-loaded: wrapped so the first open shows nothing until ready) */}
      <Suspense fallback={null}>
      {showHist && (
        <HistoryPanel
          history={history}
          onSelect={loadFromHistory}
          onClear={() => setHistory([])}
          onClose={() => setShowHist(false)}
          keepDays={keepDays}
          onKeepDaysChange={setKeepDays}
          requestExists={reqId => !!findReqById(reqId)}   // only for the "will be restored" note
          onOpenCsvRun={openSavedCsvRun}
          onRenameHistory={(entry, name) => setHistory(hs => hs.map(x => (
            x === entry || (x.ts && x.ts === entry.ts && x.reqId === entry.reqId && x.url === entry.url)
              ? (name ? { ...x, name } : (({ name: _n, ...rest }) => rest)(x))
              : x)))}
        />
      )}

      {showNetworkLog && (
        <NetworkLogPanel
          log={networkLog}
          onClear={() => setNetworkLog([])}
          onClose={() => setShowNetworkLog(false)}
        />
      )}

      {showIdTool && <IdExtractor onClose={() => setShowIdTool(false)} />}

      {varSetPanelId !== undefined && (
        <VarSetPanel
          sets={varSets}
          selected={varSetPanelId}
          onSelect={setVarSetPanelId}
          usedBy={setUsers}
          onUpdate={(id, vars) => setVarSets(vs => vs.map(x => (x.id === id ? { ...x, vars } : x)))}
          onRename={(id, name) => setVarSets(vs => vs.map(x => (x.id === id ? { ...x, name } : x)))}
          onAdd={addVarSet}
          onDuplicate={duplicateVarSet}
          onDelete={deleteVarSet}
          onExport={exportVarSet}
          onImport={() => importRef.current?.click()}
          onClose={() => setVarSetPanelId(undefined)}
          collections={collections}
          onAssign={(colId, varSetId) => setCollections(cs => cs.map(c => (c.id === colId ? { ...c, varSetId } : c)))}
        />
      )}

      {showBackend && <BackendSettings onClose={() => setShowBackend(false)} />}
      {showHealth && <HealthPanel onClose={() => setShowHealth(false)} />}

      {colVarsId && collections.some(c => c.id === colVarsId) && (
        <CollectionVarsPanel
          collection={collections.find(c => c.id === colVarsId)}
          onSave={vars => setCollections(cs => cs.map(c => (c.id === colVarsId ? { ...c, vars } : c)))}
          onClose={() => setColVarsId(null)}
        />
      )}

      {runnerCol && (
        <CollectionRunner
          collection={runnerCol}
          envVars={envVarsForCol(runnerCol)}
          onUpdateCollectionVar={(key, val) => setVar(runnerCol.id, key, val)}
          onClose={() => setRunnerColId(null)}
        />
      )}
      </Suspense>

      {showColPicker && (
        <Box
          position="fixed" inset={0} bg="rgba(0,0,0,0.3)" display="flex" alignItems="center" justifyContent="center" zIndex={400}
          onClick={e => { if (e.target === e.currentTarget) setShowColPicker(false) }}
        >
          <Box bg="#fff" borderRadius="12px" w="340px" boxShadow="0 8px 40px rgba(0,0,0,0.2)" overflow="hidden">
            <Box px={4.5} py={3.5} borderBottom={`1px solid ${C.border}`} fontWeight={700} fontSize="14px">
              Save new request to which collection?
            </Box>
            <Box maxH="320px" overflowY="auto">
              {collections.map(col => (
                <Button
                  key={col.id}
                  onClick={() => { newReq(col.id); setShowColPicker(false) }}
                  display="block" w="100%" textAlign="left" px={4.5} py={2.5}
                  variant="ghost" borderRadius={0}
                  borderBottom={`1px solid ${C.border}`} bg="#fff"
                  fontSize="13px" fontWeight="normal" color={C.text}
                  _hover={{ bg: '#f8f8fc' }}
                >
                  {col.name || 'Untitled Collection'}
                  <Text as="span" ml={1.5} color={C.muted} fontSize="11px">({col.requests.length})</Text>
                </Button>
              ))}
            </Box>
            <Box px={4.5} py={2.5} borderTop={`1px solid ${C.border}`} textAlign="right">
              <Button
                onClick={() => setShowColPicker(false)}
                size="sm" borderWidth="1px" borderColor={C.border} bg="#fff" color={C.muted} fontWeight="normal"
              >
                Cancel
              </Button>
            </Box>
          </Box>
        </Box>
      )}
    </Box>
  )
}

// ── CSV run progress: tiny pub/sub store + the minimized bar ──────────────
function createStatusStore() {
  const map = {}
  const subs = new Set()
  const emit = () => subs.forEach(f => f())
  return {
    get: (id) => map[id],
    set: (id, st) => { map[id] = st; emit() },
    del: (id) => { delete map[id]; emit() },
    subscribe: (f) => { subs.add(f); return () => subs.delete(f) },
  }
}

function CsvMiniBar({ store, id, onResume, onShow, onClear, onClose }) {
  const [, force] = useState(0)
  useEffect(() => store.subscribe(() => force(x => x + 1)), [store])
  const st = store.get(id) || {}
  const label = st.running ? `⏳ Running ${st.done}/${st.total}`
    : st.done > 0 && st.done >= st.total ? `✓ Complete ${st.done}/${st.total}`
    : st.done > 0 ? `⏸ Stopped at ${st.done}/${st.total}`
    : st.file ? `Ready · ${st.total} rows` : 'No CSV loaded'
  const pct = st.total ? Math.round((st.done / st.total) * 100) : 0
  const failPct = st.total ? Math.round(((st.failed || 0) / st.total) * 100) : 0
  const passPct = Math.max(0, pct - failPct)
  // Concept A: a dark bar under the response while the runner is tucked away
  return (
    <Flex align="center" gap={3} rowGap={2} wrap="wrap" mx={3} mt={2.5} mb={1} px={3.5} py={2} flexShrink={0}
      bg="#13152A" color="#E7E8F3" borderRadius="12px" boxShadow="0 6px 18px rgba(14,16,32,.18)">
      <Flex align="center" gap={2}>
        <Box w="8px" h="8px" borderRadius="50%" bg={st.running ? '#34D399' : st.done && st.done < st.total ? '#F59E0B' : st.done ? '#34D399' : '#8C91B5'} />
        <Text fontSize="13px" fontWeight={600} whiteSpace="nowrap">CSV run · {st.running ? 'running' : st.done && st.done >= st.total ? 'complete' : st.done ? 'stopped' : st.file ? 'ready' : 'empty'}</Text>
      </Flex>
      {st.file && <Text fontSize="11px" color="#8C91B5" fontFamily={C.mono} noOfLines={1} maxW="200px">{st.file}</Text>}
      <Text fontSize="12px" color="#B3B7D6" fontFamily={C.mono} whiteSpace="nowrap" title={label}>{st.done || 0} / {st.total || 0}</Text>
      <Flex flex="1 1 120px" maxW="260px" h="6px" borderRadius="full" overflow="hidden" bg="#2A2E4A" role="img" aria-label={`${pct}% done`}>
        <Box w={`${passPct}%`} bg="#34D399" transition="width .3s" />
        <Box w={`${failPct}%`} minW={st.failed ? '3px' : 0} bg="#F87171" transition="width .3s" />
      </Flex>
      {st.done > 0 && (
        <Text fontSize="12px" fontFamily={C.mono} whiteSpace="nowrap">
          <Text as="span" color="#34D399">✓ {st.passed}</Text>{'  '}<Text as="span" color="#F87171">✗ {st.failed}</Text>
        </Text>
      )}
      {st.running && st.eta && <EtaText eta={st.eta} fontSize="12px" color="#B4A8FF" whiteSpace="nowrap" />}
      <Flex ml="auto" gap={1.5} wrap="wrap">
        {!st.running && st.done > 0 && st.done < st.total && (
          <Button size="sm" h="32px" bg="#059669" color="#fff" fontWeight={600} _hover={{ bg: '#047857' }}
            onClick={onResume} title={`Run the remaining ${st.total - st.done} rows, keeping the results so far`}>▶ Resume</Button>
        )}
        <Button size="sm" h="32px" bg={C.pu} color="#fff" fontWeight={600} _hover={{ bg: C.pu2 }}
          onClick={onShow} title="Show the CSV runner again">▲ Expand</Button>
        <Button size="sm" h="32px" variant="outline" borderColor="#2A2E4A" bg="transparent" color="#E7E8F3" fontWeight="normal" _hover={{ bg: 'rgba(255,255,255,0.06)' }}
          isDisabled={!st.done && !st.running && !st.file} onClick={onClear} title="Clear the results and the loaded IDs / CSV">Clear</Button>
        <Button size="sm" h="32px" variant="ghost" color="#8C91B5" minW="32px" px={1} _hover={{ color: '#fff', bg: 'rgba(255,255,255,0.06)' }}
          onClick={onClose} title="Close the CSV runner (a running run is stopped and saved)" aria-label="Close the CSV runner">✕</Button>
      </Flex>
    </Flex>
  )
}

// ── performance helpers ────────────────────────────────────────────────────
const EMPTY_OBJ = Object.freeze({})

// S('name', fn) returns the SAME function every render (so memoized children
// don't redraw just because App made a new arrow function), while still
// calling the newest fn -- no stale state.
function useStableFns() {
  const fns = useRef({})
  const stubs = useRef({})
  return useCallback((name, fn) => {
    fns.current[name] = fn
    if (!stubs.current[name]) stubs.current[name] = (...args) => fns.current[name]?.(...args)
    return stubs.current[name]
  }, [])
}

function PageLoading() {
  return (
    <Flex flex={1} align="center" justify="center" color="#94a3b8" fontSize="12px">Loading…</Flex>
  )
}

// Slim bar on top of a tool page (Formatter / Compare / Schema): the way back
// to the requests. Esc does the same when you're not typing in the tool.
function ToolBackBar({ title, onBack }) {
  return (
    <Flex align="center" gap={3} px={4} h="38px" flexShrink={0} bg="#fff" borderBottom={`1px solid ${C.border}`}>
      <Button onClick={onBack} size="sm" h="28px" variant="ghost" leftIcon={<span aria-hidden>←</span>}
        fontSize="12.5px" fontWeight={600} color={C.pu} _hover={{ bg: 'rgba(124,106,247,0.08)' }}>
        Back to requests
      </Button>
      <Text fontSize="11px" color="#94a3b8">Esc</Text>
      <Box w="1px" h="16px" bg={C.border} />
      <Text fontSize="13px" fontWeight={700} color="#161828">{title}</Text>
    </Flex>
  )
}
