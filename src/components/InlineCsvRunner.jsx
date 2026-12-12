import { useState, useRef, useEffect, useMemo, useCallback, Fragment, memo } from 'react'
import { Box, Flex, Text, Input, InputGroup, InputLeftElement, Button, Textarea, Select, Checkbox, Menu, MenuButton, MenuList, MenuItem, MenuDivider, MenuOptionGroup, MenuItemOption, useToast, Alert, AlertIcon, AlertTitle, AlertDescription, ButtonGroup, IconButton, Tooltip, Wrap, WrapItem, useDisclosure } from '@chakra-ui/react'
import { C, SC } from '../constants.jsx'
import CsvResponseBody from './CsvResponseBody.jsx'
import { getApiUrl, parseCSV, truncateResponseBody, downloadFile, resolveTemplate, getSavedTimeoutMs, snapshotRequest } from '../utils/helpers.js'
import { csvRunsAvailable, saveRunMeta, saveRunInput, resetRunResults, appendRunResult, loadRun, deleteRun, newRunId, getCurrentRunId, setCurrentRunId } from '../utils/csvRunStore.js'

// onMinimize  -- shrink to the slim bar above the response (App keeps this
//                component mounted, so a run carries on while minimized)
// onStatus    -- reports progress for that bar: { running, done, total, passed, failed, file, eta }
// clearSignal  -- bumped by the bar's Clear button
// resumeSignal -- bumped by the bar's "Resume run" button
// visible      -- false while another tab is shown: the run carries on, but
//                 the hidden table is refreshed only once a second
// maximized / onToggleMaximize -- runner fills the whole request area
// ── Time-left estimate ──────────────────────────────────────────────────
export const fmtDuration = (ms) => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60), r = s % 60
  if (m < 60) return `${m}m ${String(r).padStart(2, '0')}s`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}
// eta = { ms, at }: ms left as measured at time `at`; counts down every second
export function EtaText({ eta, withClock = true, ...props }) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    if (!eta) return
    setNow(Date.now())
    const t = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [eta])
  if (!eta) return null
  const left = Math.max(0, eta.ms - (now - eta.at))
  const finish = new Date(eta.at + eta.ms)
  return (
    <Text as="span" title="Estimated from the average time of recent rows plus the delay between rows" {...props}>
      ≈ {fmtDuration(left)} left{withClock ? ` · done by ${finish.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}` : ''}
    </Text>
  )
}

function InlineCsvRunner({ request, getRequest, colId, envVars, collectionVars, onClose, onMinimize, onStatus, clearSignal = 0, resumeSignal = 0, openRun = null, visible = true, maximized = false, onToggleMaximize }) {
  // the request as it is right now (the runner skips redrawing on edits, see the memo at the bottom)
  const latestRequest = () => (getRequest ? getRequest(request.id) : null) || request
  const visibleRef = useRef(visible)
  visibleRef.current = visible
  // While the whole window is hidden (minimized / behind other apps) the run
  // continues at full speed but the table is only refreshed every few
  // seconds; the moment the window is shown again it catches up in one go.
  const liveRowsRef = useRef(null)     // the running loop's results array
  useEffect(() => {
    const onVis = () => { if (!document.hidden && liveRowsRef.current) setResults([...liveRowsRef.current]) }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])
  const toast = useToast()
  const rowsRef = useRef([])   // live copy of csvRows for the running loop
  const [csvRows,    setCsvRows]    = useState([])
  rowsRef.current = csvRows
  const [csvHeaders, setCsvHeaders] = useState([])
  const [csvFile,    setCsvFile]    = useState(null)
  const [running,    setRunning]    = useState(false)
  const [results,    setResults]    = useState([])
  const [delay,      setDelay]      = useState(0)
  // The run reads the delay through this ref on every row, so changing
  // Delay (ms) mid-run applies from the next wait -- even the wait that is
  // already counting down is shortened / lengthened to the new value.
  const delayRef = useRef(0)
  delayRef.current = delay
  // Expanded rows (several can be open; "Expand page" opens a whole page)
  const [expanded, setExpanded] = useState(() => new Set())
  const setExpandedRow = (i) => setExpanded(i == null ? new Set() : new Set([i]))
  const toggleRow = useCallback((i) => setExpanded(prev => { const n = new Set(prev); if (n.has(i)) n.delete(i); else n.add(i); return n }), [])

  // Paging: only one page of the table is drawn, so a 24,000-row CSV stays
  // fast to run, scroll, expand and collapse.
  const [pageSize, setPageSize] = useState(() => { try { return Number(localStorage.getItem('apm_csv_pagesize')) || 100 } catch { return 100 } })
  const [page, setPage] = useState(0)
  const [follow, setFollow] = useState(true)   // keep the page on the row being run
  const abortRef = useRef(false)
  const runIdRef = useRef(0)   // bumped by Clear / a new run, so an older run in flight can't write back
  const csvRef   = useRef(null)

  // ── search across every row's response + pass/fail filter ──
  const [findAll, setFindAll]   = useState('')
  const [findQ,   setFindQ]     = useState('')      // debounced
  const [statusFilter, setStatusFilter] = useState('all')   // all | passed | failed
  useEffect(() => { const t = setTimeout(() => setFindQ(findAll.trim() ? findAll : ''), 250); return () => clearTimeout(t) }, [findAll])
  // The table lists EVERY input row (pasted or from the CSV) as soon as it
  // is loaded -- "—" / Pending until it runs -- and each row fills in with
  // its status code, result, time and response as the run reaches it.
  // results[i] belongs to tableRows[i]. (No CSV at all = one plain run.)
  const tableRows = useMemo(() => (csvRows.length ? csvRows : (results.length ? [{}] : [])), [csvRows, results.length > 0])
  // hits per row: response body, error, status and the row's own values
  const hits = useMemo(() => {
    if (!findQ) return null
    const t = findQ.toLowerCase()
    return tableRows.map((rv, i) => {
      const r = results[i]
      const hay = [r?.rawBody ?? '', r?.error ?? '', r ? `${r.status} ${r.statusText ?? ''}` : '', ...Object.entries(rv || {}).map(([k, v]) => `${k}=${v}`)].join('\n').toLowerCase()
      let n = 0, i2 = hay.indexOf(t)
      while (i2 !== -1 && n < 999) { n++; i2 = hay.indexOf(t, i2 + t.length) }
      return n
    })
  }, [findQ, results, tableRows])
  const visibleIdx = useMemo(() => tableRows.map((_, i) => i).filter(i => {
    const r = results[i]
    if (statusFilter === 'passed' && !(r && r.passed)) return false
    if (statusFilter === 'failed' && !(r && !r.passed && !r.error)) return false   // got a response, not 2xx
    if (statusFilter === 'error' && !(r && r.error)) return false                  // no response at all
    if (statusFilter === 'pending' && r) return false
    if (hits && !hits[i]) return false
    return true
  }), [results, statusFilter, hits, tableRows])

  const pageCount = Math.max(1, Math.ceil(visibleIdx.length / pageSize))
  // live row's position in the (sorted) visible list -- binary search
  const livePos = useMemo(() => {
    if (!running) return -1
    const target = results.length
    let lo = 0, hi = visibleIdx.length - 1
    while (lo <= hi) { const m = (lo + hi) >> 1; if (visibleIdx[m] === target) return m; if (visibleIdx[m] < target) lo = m + 1; else hi = m - 1 }
    return -1
  }, [running, results.length, visibleIdx])
  useEffect(() => { setPage(0) }, [findQ, statusFilter, pageSize])
  useEffect(() => { if (follow && livePos >= 0) setPage(Math.floor(livePos / pageSize)) }, [follow, livePos, pageSize])
  // Following live also scrolls the table to the row being run right now:
  // centred when you click "Follow live", then kept in view as it moves on.
  // Scrolling the table yourself (mouse wheel) stops following.
  const tableScrollRef = useRef(null)
  const followJumpRef = useRef(false)   // next scroll should centre (just clicked)
  useEffect(() => {
    if (!follow || !running || livePos < 0) return
    const box = tableScrollRef.current
    if (!box) return
    const raf = requestAnimationFrame(() => {
      const tr = box.querySelector(`tr[data-row="${results.length}"]`)
      if (!tr) return
      const b = box.getBoundingClientRect(), r = tr.getBoundingClientRect()
      const head = box.querySelector('thead')?.getBoundingClientRect().height || 0
      const centre = followJumpRef.current
      followJumpRef.current = false
      if (centre) box.scrollTop += (r.top - b.top) - (box.clientHeight - r.height) / 2
      else if (r.bottom > b.bottom - 8) box.scrollTop += r.bottom - b.bottom + 48
      else if (r.top < b.top + head) box.scrollTop -= (b.top + head) - r.top + 8
    })
    return () => cancelAnimationFrame(raf)
  }, [follow, running, livePos, results.length, page, expanded.size])
  // functional update, so it can't undo the reset-to-page-1 above when both run together
  useEffect(() => { setPage(p => Math.min(p, pageCount - 1)) }, [pageCount])
  useEffect(() => { try { localStorage.setItem('apm_csv_pagesize', String(pageSize)) } catch { /* ignore */ } }, [pageSize])
  // page to go back to after a saved run is reopened -- declared AFTER the
  // reset-to-page-1 effect above, so in the same commit this one wins
  const pendingPageRef = useRef(null)
  useEffect(() => {
    if (pendingPageRef.current != null && tableRows.length) { setPage(pendingPageRef.current); pendingPageRef.current = null }
  }, [tableRows.length, statusFilter]) // eslint-disable-line react-hooks/exhaustive-deps
  // clamped here, so a filter change can never show an out-of-range page even for one frame
  const curPage = Math.min(page, pageCount - 1)
  const pageIdx = useMemo(() => visibleIdx.slice(curPage * pageSize, curPage * pageSize + pageSize), [visibleIdx, curPage, pageSize])
  const goPage = (n) => { setFollow(false); setPage(Math.max(0, Math.min(pageCount - 1, n))) }
  // changing the filter starts at page 1 (set in the same click, not an effect later)
  const pickFilter = (k) => { setStatusFilter(k); setPage(0); setFollow(false) }

  // stable handlers for the memoized rows
  const downloadRowRef = useRef(null)
  const onDownloadRow = useCallback((i) => downloadRowRef.current?.(i), [])

  // ── ⬇ Download: what was SENT (method, final URL, headers, body) and what
  // came BACK (status, headers, full body) for every row -- as CSV or JSON.
  // Tokens/cookies are masked by default so a shared file doesn't leak them.
  const [maskSecrets, setMaskSecrets] = useState(true)
  const SECRET_HDR = /^(authorization|proxy-authorization|cookie|set-cookie|x-api-key|api-key|apikey|x-auth-token|x-access-token|token)$/i
  const maskVal = (v) => {
    const t = String(v ?? '')
    const m = /^(Bearer|Basic|Token)\s+(.+)$/i.exec(t)
    const secret = m ? m[2] : t
    const short = secret.length <= 10 ? '••••' : `${secret.slice(0, 4)}…${secret.slice(-4)}`
    return m ? `${m[1]} ${short}` : short
  }
  const cleanHeaders = (h) => Object.fromEntries(Object.entries(h || {}).map(([k, v]) => [k, maskSecrets && SECRET_HDR.test(k) ? maskVal(v) : v]))
  const recordFor = (i) => {
    const rv = tableRows[i] || {}
    const r = results[i]
    const bodyText = r ? (r.rawBodyFull ?? r.rawBody ?? '') : ''
    return {
      row: i + 1,
      values: rv,
      result: !r ? 'pending' : r.error ? 'error' : r.passed ? 'passed' : 'failed',
      request: r?.sent ? { method: r.sent.method, url: r.sent.url, headers: cleanHeaders(r.sent.headers), body: r.sent.body ?? '' } : null,
      response: r && !r.error ? { status: r.status, statusText: r.statusText, headers: cleanHeaders(r.resHeaders), body: bodyText } : null,
      error: r?.error || undefined,
      time_ms: r ? r.elapsed : undefined,
    }
  }
  const tryJson = (t) => { try { return JSON.parse(t) } catch { return t } }
  const saveText = async (name, text, what) => {
    try {
      const res = await downloadFile(name, text)
      if (!res?.cancelled) toast({ title: `Downloaded ${what}`, description: res?.path || res?.name, status: 'success', duration: 3000, position: 'bottom-right' })
    } catch (e) { toast({ title: 'Download failed', description: e.message, status: 'error', duration: 4000, position: 'bottom-right' }) }
  }
  const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  // Rows ticked in the table (☑ column) -- download just those. Shift-click
  // ticks / unticks a whole range. Cleared when the results are cleared.
  const [picked, setPicked] = useState(() => new Set())
  const lastPickRef = useRef(null)
  useEffect(() => { if (!results.length) { setPicked(new Set()); lastPickRef.current = null } }, [results.length])
  const pickedIdx = useMemo(() => [...picked].filter(i => results[i]).sort((a, b) => a - b), [picked, results])
  const pickRowRef = useRef(null)
  pickRowRef.current = (i, shift) => {
    setPicked(prev => {
      const next = new Set(prev), on = !prev.has(i)
      const last = lastPickRef.current
      if (shift && last != null && last !== i) {
        const a = visibleIdx.indexOf(last), b = visibleIdx.indexOf(i)
        if (a >= 0 && b >= 0) {
          visibleIdx.slice(Math.min(a, b), Math.max(a, b) + 1).forEach(k => { if (results[k]) { if (on) next.add(k); else next.delete(k) } })
          return next
        }
      }
      if (on) next.add(i); else next.delete(i)
      return next
    })
    lastPickRef.current = i
  }
  const onPickRow = useCallback((i, shift) => pickRowRef.current?.(i, shift), [])
  const pickMany = (idx, on = true) => setPicked(prev => { const n = new Set(prev); idx.forEach(i => { if (results[i]) { if (on) n.add(i); else n.delete(i) } }); return n })

  // Which rows a download covers (picked in the ⬇ Download menu)
  const [dlChoice, setDlWhich] = useState(null)   // null = not chosen yet
  const dlMenu = useDisclosure()   // the Download menu closes after a download
  // a choice that was removed from the list (old error choices) falls back to all

  const rowSets = useMemo(() => {
    const all = tableRows.map((_, i) => i)
    const ran = all.filter(i => results[i])
    const codes = {}
    ran.forEach(i => { const r = results[i]; if (!r.error) { const k = String(r.status); (codes[k] = codes[k] || { text: r.statusText, idx: [] }).idx.push(i) } })
    return {
      all: ran,                                                        // everything that was triggered
      problems: ran.filter(i => !results[i].passed),                   // failed + errors
      failed: ran.filter(i => !results[i].passed && !results[i].error),
      errors: ran.filter(i => results[i].error),
      passed: ran.filter(i => results[i].passed),
      codes,
    }
  }, [tableRows, results])
  // Error groups, built from what this run actually got back: one per failing
  // status code ("404 Not Found") and one per kind of error ("Timeout",
  // "ECONNREFUSED", ...). Biggest group first.
  const errKind = (msg) => {
    const m = String(msg || '')
    if (/timed?\s?out|ETIMEDOUT|ESOCKETTIMEDOUT|aborted due to timeout/i.test(m)) return 'Timeout'
    const code = m.match(/\b(E[A-Z_]{3,}|UND_ERR_[A-Z_]+|CERT_[A-Z_]+)\b/)
    if (code) return code[1]
    return m.split(/[:\n]/)[0].trim().slice(0, 60) || 'Error'
  }
  const errGroups = useMemo(() => {
    const g = new Map()
    rowSets.problems.forEach(i => {
      const r = results[i]
      const key = r.error ? 'err:' + errKind(r.error) : 'status:' + r.status
      if (!g.has(key)) g.set(key, { key, isErr: !!r.error, label: r.error ? errKind(r.error) : `${r.status} ${r.statusText || ''}`.trim(), idx: [] })
      g.get(key).idx.push(i)
    })
    return [...g.values()].sort((a, b) => b.idx.length - a.idx.length || a.label.localeCompare(b.label))
  }, [rowSets, results]) // eslint-disable-line react-hooks/exhaustive-deps
  // groups switched OFF (so a new kind of error that turns up is included)
  const [errOff, setErrOff] = useState(() => new Set())
  const [errListOpen, setErrListOpen] = useState(false)
  const toggleErr = (key) => setErrOff(prev => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n })
  const errSelIdx = useMemo(() => errGroups.filter(g => !errOff.has(g.key)).flatMap(g => g.idx).sort((a, b) => a - b), [errGroups, errOff])
  const errSelCount = errGroups.filter(g => !errOff.has(g.key)).length
  // Which requests the Download menu covers: what you picked, or -- until you
  // pick -- the errors when there are any, else everything. A choice that no
  // longer applies (e.g. no errors left, nothing ticked) falls back the same way.
  const dlValid = (w) => w && (w === 'errsel' ? errGroups.length > 0 : w === 'picked' ? pickedIdx.length > 0
    : w.startsWith('code:') ? !!rowSets.codes[w.slice(5)] : ['all', 'passed', 'shown'].includes(w))
  const dlWhich = dlValid(dlChoice) ? dlChoice : (errGroups.length ? 'errsel' : 'all')
  const otherCodes = Object.entries(rowSets.codes).filter(([code]) => !errGroups.some(g => g.key === 'status:' + code)).sort()

  const idxFor = (which) => which === 'errsel' ? errSelIdx
    : which === 'picked' ? pickedIdx
    : which === 'shown' ? visibleIdx.filter(i => results[i])
    : which.startsWith('code:') ? (rowSets.codes[which.slice(5)]?.idx || [])
    : (rowSets[which] || [])
  const whichLabel = (which) => ({ all: 'all', problems: 'failed-and-errors', failed: 'failed', errors: 'errors', passed: 'passed', shown: 'shown', picked: 'selected', errsel: 'errors' }[which] || which.replace(':', '-'))
  const download = (format, which = dlWhich) => {
    const idx = idxFor(which)
    if (!idx.length) { toast({ title: 'Nothing to download for that choice', status: 'info', duration: 2000, position: 'bottom-right' }); return }
    const recs = idx.map(recordFor)
    const n = recs.length
    if (format === 'json') {
      const out = recs.map(rc => ({ ...rc, response: rc.response ? { ...rc.response, body: tryJson(rc.response.body) } : null, request: rc.request ? { ...rc.request, body: rc.request.body ? tryJson(rc.request.body) : rc.request.body } : null }))
      return saveText(`csv-run-${whichLabel(which)}-${stamp()}.json`, JSON.stringify(out, null, 2), `${n} requests + responses (JSON)`)
    }
    if (format === 'bodies') {
      const out = recs.map(rc => (rc.response ? tryJson(rc.response.body) : null))
      return saveText(`csv-run-${whichLabel(which)}-responses-${stamp()}.json`, JSON.stringify(out, null, 2), `${n} responses (JSON)`)
    }
    // CSV: one line per row
    const varKeys = [...new Set(tableRows.flatMap(rv => Object.keys(rv || {})))]
    const q = (v) => { const t = String(v ?? ''); return /[",\r\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t }
    const lines = [[...varKeys, 'row', 'result', 'method', 'url', 'request_headers', 'request_body', 'status', 'status_text', 'time_ms', 'response_headers', 'response_body', 'error'].join(',')]
    recs.forEach(rc => lines.push([
      ...varKeys.map(k => rc.values?.[k]), rc.row, rc.result,
      rc.request?.method, rc.request?.url, rc.request ? JSON.stringify(rc.request.headers) : '', rc.request?.body,
      rc.response?.status, rc.response?.statusText, rc.time_ms, rc.response ? JSON.stringify(rc.response.headers) : '', rc.response?.body, rc.error,
    ].map(q).join(',')))
    // BOM so Excel opens UTF-8 correctly
    return saveText(`csv-run-${whichLabel(which)}-${stamp()}.csv`, '\uFEFF' + lines.join('\r\n'), `${n} requests + responses (CSV)`)
  }
  downloadRowRef.current = (i) => downloadRow(i)
  const downloadRow = (i) => saveText(`csv-run-row${i + 1}-${stamp()}.json`, JSON.stringify((() => {
    const rc = recordFor(i)
    return { ...rc, response: rc.response ? { ...rc.response, body: tryJson(rc.response.body) } : null, request: rc.request ? { ...rc.request, body: rc.request.body ? tryJson(rc.request.body) : rc.request.body } : null }
  })(), null, 2), `row ${i + 1}`)

  const allText = [request.url, ...(request.headers || []).map(h => h.key + ' ' + h.value), ...(request.params || []).map(p => p.key + ' ' + p.value), request.body || ''].join(' ')
  const apiVars = [...new Set([...allText.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]))]

  // resolveTemplate: handles {{base-url}} / {{api.key}} names, Postman
  // dynamic vars ({{$guid}}...), and non-string input.
  // Precedence: CSV row > environment in use > collection.
  const resolve = (s, rv = {}) => resolveTemplate(s, withAliases(rv), envVars, collectionVars)
  // CSV headers like "Content ID" can't be written as {{Content ID}}, so
  // each header also answers to contentId / content_id / ContentID / Content_ID
  const headerNames = useMemo(() => new Set(csvHeaders.flatMap(h => [h, ...headerAliases(h)])), [csvHeaders])

  const handleCSV = (e) => {
    const file = e.target.files?.[0]; if (!file) return
    const reader = new FileReader()
    reader.onload = (ev) => {
      const rows = parseCSV(ev.target.result)
      applyRows(rows, rows.length ? Object.keys(rows[0]) : [], file.name)
    }
    reader.readAsText(file); e.target.value = ''
  }

  // new data replaces the old run's results (they belonged to other rows)
  const applyRows = (rows, headers, label) => {
    if (results.length || running) clearResults()
    else detachSaved()
    setCsvRows(rows); setCsvHeaders(headers); setCsvFile(label)
    startSavedRun(rows, headers, label)
  }

  // ── Paste list: IDs (or any values) typed/pasted, one per line ──
  // Commas, tabs and semicolons also separate values, so "1,2,3" or a
  // column copied from Excel both work. If the first line is a header of
  // known {{variables}} ("id,lang"), the text is read as CSV instead, so
  // several variables can be filled at once.
  const [showPaste, setShowPaste] = useState(false)
  const [pasteText, setPasteText] = useState('')
  const [pasteVar,  setPasteVar]  = useState('')   // name typed when the request has no {{variables}} yet
  // {{variables}} the pasted values fill, in column order. One ticked: the
  // classic list. Several: a line with one value fills all of them; a line
  // with one value per ticked variable (tab / comma / ; separated, e.g. Excel
  // columns) fills them in order.
  const [pasteVarsSel, setPasteVarsSel] = useState([])
  const pasteVars = useMemo(() => {
    const picked = pasteVarsSel.filter(v => apiVars.includes(v))
    return picked.length ? picked : [pasteVar || apiVars[0] || 'id']
  }, [pasteVarsSel, pasteVar, apiVars.join('|')]) // eslint-disable-line react-hooks/exhaustive-deps
  const togglePasteVar = (v) => setPasteVarsSel(sel => {
    const cur = sel.filter(x => apiVars.includes(x))
    const base = cur.length ? cur : [apiVars[0]].filter(Boolean)
    if (base.includes(v)) return base.length > 1 ? base.filter(x => x !== v) : base   // keep at least one
    return [...base, v]
  })
  const [dedupe,    setDedupe]    = useState(true)
  const pasteParsed = useMemo(() => {
    const text = pasteText.trim()
    if (!text) return { mode: 'list', rows: [], headers: pasteVars.length > 1 ? pasteVars : [], dupes: 0, bad: 0 }
    const first = text.split(/\r?\n/)[0]
    const heads = first.split(',').map(h => h.replace(/^"|"$/g, '').trim())
    if (heads.length > 1 && heads.every(h => apiVars.includes(h))) {
      const rows = parseCSV(text)
      return { mode: 'csv', rows, headers: heads, dupes: 0 }
    }
    if (pasteVars.length > 1) {
      const names = pasteVars
      const unq = v => v.trim().replace(/^["']|["']$/g, '').trim()
      let lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
      // a header line naming the variables isn't data
      const h0 = lines[0]?.split(/[\t,;]/).map(c => unq(c).toLowerCase()) || []
      if (h0.length && h0.every(c => names.map(n => n.toLowerCase()).includes(c))) lines = lines.slice(1)
      let rows = [], bad = 0, same = 0
      for (const l of lines) {
        const cells = l.split(l.includes('\t') ? '\t' : /[,;]/).map(unq)
        if (cells.length === 1 && cells[0]) { same++; rows.push(Object.fromEntries(names.map(n => [n, cells[0]]))) }
        else if (cells.length === names.length) rows.push(Object.fromEntries(names.map((n, i) => [n, cells[i]])))
        else bad++
      }
      const before = rows.length
      if (dedupe) { const seen = new Set(); rows = rows.filter(r => { const k = JSON.stringify(r); if (seen.has(k)) return false; seen.add(k); return true }) }
      return { mode: 'multi', rows, headers: names, dupes: before - rows.length, bad, same }
    }
    const name = pasteVars[0]
    let vals = text.split(/[\r\n,\t;]+/).map(v => v.trim().replace(/^["']|["']$/g, '').trim()).filter(Boolean)
    // a pasted header line that IS the variable name ("id") isn't a value
    if (vals[0] && vals[0].toLowerCase() === name.toLowerCase()) vals = vals.slice(1)
    const before = vals.length
    if (dedupe) vals = [...new Set(vals)]
    return { mode: 'list', rows: vals.map(v => ({ [name]: v })), headers: [name], dupes: before - vals.length }
  }, [pasteText, pasteVars, dedupe, apiVars.join('|')]) // eslint-disable-line react-hooks/exhaustive-deps
  const pasteLabel = (n, headers) => pasteParsed.mode === 'csv' ? `Pasted CSV · ${n} rows` : `Pasted list · ${n} × ${headers.map(h => `{{${h}}}`).join(', ')}`
  const applyPaste = () => {
    const { rows, headers, mode } = pasteParsed
    if (!rows.length) return
    applyRows(rows, headers, pasteLabel(rows.length, headers))
    setShowPaste(false)
  }

  // ➕ Append: when IDs are already loaded (same variable), only the values
  // that aren't in the list yet are added to the END. A run in progress is
  // NOT stopped -- it simply carries on into the new rows; a finished or
  // stopped run shows them as Pending and ▶ Resume runs just those.
  const sameHeaders = csvRows.length > 0 && pasteParsed.headers.join('|') === csvHeaders.join('|')
  const freshRows = useMemo(() => {
    if (!sameHeaders) return pasteParsed.rows
    const have = new Set(csvRows.map(r => JSON.stringify(r)))
    return pasteParsed.rows.filter(r => !have.has(JSON.stringify(r)))
  }, [sameHeaders, pasteParsed, csvRows])
  const appendPaste = () => {
    if (!sameHeaders || !freshRows.length) return
    const next = [...csvRows, ...freshRows]
    rowsRef.current = next   // the running loop sees the new rows immediately
    setCsvRows(next)
    const label = pasteLabel(next.length, csvHeaders)
    setCsvFile(label)
    if (savedIdRef.current) { saveRunInput(savedIdRef.current, { rows: next, headers: csvHeaders }).catch(onSaveErr); saveMeta({ total: next.length, label }) }
    else startSavedRun(next, csvHeaders, label)
    setShowPaste(false)
    toast({
      title: `Added ${freshRows.length} new ID${freshRows.length === 1 ? '' : 's'} (rows ${csvRows.length + 1}–${next.length})`,
      description: running ? 'The run carries on into them.' : results.length ? 'Press ▶ Resume to run just the new ones.' : undefined,
      status: 'success', duration: 3000, position: 'bottom-right',
    })
  }
  const [waiting, setWaiting] = useState(null)   // { ms, next } while sleeping between requests

  // ── Saved runs: survive a crash / restart ──────────────────────────────
  // The loaded ids, every finished row and the row about to be sent are
  // written to disk AS THE RUN GOES (see csv-run-* in electron/main.js), so
  // a sudden restart loses at most the request that was in flight. On the
  // next start the runner reopens on the same ids, results, page and filter.
  const canSave = csvRunsAvailable()
  const savedIdRef = useRef(null)     // saved run this runner is showing
  const metaRef    = useRef({})
  const [interrupted, setInterrupted] = useState(null)   // { at, unknownRow } after a crash / restart
  const saveErrShown = useRef(false)
  const onSaveErr = (e) => {
    if (saveErrShown.current) return
    saveErrShown.current = true
    toast({ title: 'Could not save CSV run progress', description: e?.message, status: 'warning', duration: 6000, position: 'bottom-right' })
  }
  const saveMeta = (patch) => {
    const id = savedIdRef.current
    if (!id) return
    // updatedAt = last time anything was saved (used to auto-delete old runs);
    // ranAt = last time requests were actually SENT (what History shows and
    // sorts by -- opening a run or changing its page/filter must not move it)
    metaRef.current = { ...metaRef.current, ...patch, updatedAt: Date.now() }
    saveRunMeta(id, metaRef.current).catch(onSaveErr)
  }
  const attach = (id) => { savedIdRef.current = id; setCurrentRunId(request.id, id) }
  // a new saved run for this list of rows (the previous run stays in 🕐 History → CSV runs)
  const startSavedRun = (rows, headers, label, status = 'ready') => {
    if (!canSave || !rows?.length) { savedIdRef.current = null; setCurrentRunId(request.id, null); return }
    const rq = latestRequest()   // the request as it is now
    const id = newRunId()
    attach(id)
    metaRef.current = {
      id, requestId: rq.id, requestName: rq.name || '', method: rq.method, url: rq.url,
      colId: colId || null, requestSnap: snapshotRequest(rq),   // to restore the request if it's deleted later
      label: label || '', total: rows.length, done: 0, passed: 0, failed: 0,
      status, inflight: null, delay: delayRef.current, createdAt: Date.now(), view: { page: 0, statusFilter: 'all' },
    }
    saveRunInput(id, { rows, headers }).catch(onSaveErr)
    resetRunResults(id).catch(onSaveErr)
    saveMeta({})
  }
  // stop showing the current saved run (it is kept on disk unless it never ran a row)
  const detachSaved = () => {
    const id = savedIdRef.current
    if (!id) return
    if (!metaRef.current.done) deleteRun(id).catch(() => {})
    else if (metaRef.current.status === 'running') saveMeta({ status: 'stopped', inflight: null })
    savedIdRef.current = null; metaRef.current = {}
    setCurrentRunId(request.id, null)
    setInterrupted(null)
  }
  // reopen a saved run: its ids, results, delay, page and filter
  const openSavedRun = async (id) => {
    const data = await loadRun(id).catch(() => null)
    if (!data) { if (getCurrentRunId(request.id) === id) setCurrentRunId(request.id, null); return false }
    const { meta, input, results: res, loadError } = data
    // fewer results came back than the run had saved: say so, instead of
    // quietly showing an emptier run (Resume would then re-send rows)
    if (loadError || (meta.done || 0) > res.length + 1) {
      toast({ title: 'Some saved results could not be loaded', status: 'warning', duration: 9000, isClosable: true, position: 'bottom-right',
        description: `${res.length.toLocaleString()} of ${(meta.done || 0).toLocaleString()} saved rows were read${loadError ? ` (${loadError})` : ''}. Resume continues from row ${res.length + 1}.` })
    }
    runIdRef.current++; abortRef.current = true; liveRowsRef.current = null
    setRunning(false); setWaiting(null); setExpanded(new Set()); setFindAll('')
    const rows = input.rows || []
    rowsRef.current = rows
    setCsvRows(rows); setCsvHeaders(input.headers || []); setCsvFile(meta.label || null)
    setResults(res); setDelay(meta.delay || 0)
    setFollow(false)
    setStatusFilter(meta.view?.statusFilter || 'all')
    pendingPageRef.current = meta.view?.page || 0
    attach(id)
    const nOk = res.filter(r => r.passed).length
    // Keep the run's own saved counts when fewer rows could be read back, so
    // History still shows how far it really got ("Last row 8,100 of 15,000").
    // They're replaced as soon as a new row runs.
    metaRef.current = (meta.done || 0) > res.length
      ? { ...meta }
      : { ...meta, done: res.length, passed: nOk, failed: res.length - nOk }
    // still marked "running" = the app was closed / crashed in the middle
    const wasCut = (meta.status === 'running' || meta.status === 'interrupted') && res.length < rows.length
    if (wasCut) {
      // the row that was being sent has no saved result: the server may or may not have got it
      const unknownRow = meta.inflight != null && meta.inflight === res.length ? meta.inflight : null
      setInterrupted({ at: res.length, unknownRow })
      saveMeta({ status: 'interrupted' })
    } else setInterrupted(null)
    return true
  }
  // on start: reopen the run this request's runner was showing last time
  useEffect(() => {
    const id = canSave ? getCurrentRunId(request.id) : null
    if (id) openSavedRun(id)
  }, []) // eslint-disable-line react-hooks/exhaustive-deps
  // remember the page / filter, so a reopened run shows the same place
  useEffect(() => {
    if (!savedIdRef.current || pendingPageRef.current != null) return
    const t = setTimeout(() => saveMeta({ view: { page: curPage, statusFilter } }), 400)
    return () => clearTimeout(t)
  }, [curPage, statusFilter]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (savedIdRef.current && !running) saveMeta({ delay }) }, [delay]) // eslint-disable-line react-hooks/exhaustive-deps

  // Saved runs are listed in the 🕐 History panel (CSV runs tab). Opening
  // one there bumps openRun; deleting the run shown here empties the runner.
  const openFromHistory = async (id) => {
    if (running) { toast({ title: 'Stop the current run first', description: 'Then open the saved run again from 🕐 History.', status: 'info', duration: 3000, position: 'bottom-right' }); return }
    if (id === savedIdRef.current) return
    if (savedIdRef.current && !metaRef.current.done) deleteRun(savedIdRef.current).catch(() => {})   // an un-run list isn't worth keeping
    await openSavedRun(id)
  }
  const lastOpenRun = useRef(openRun?.n || 0)
  useEffect(() => {
    if (!openRun || openRun.n === lastOpenRun.current) return
    lastOpenRun.current = openRun.n
    openFromHistory(openRun.id)
  }, [openRun]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const onDeleted = (e) => {
      if (!e.detail || e.detail !== savedIdRef.current || running) return
      savedIdRef.current = null; metaRef.current = {}; setCurrentRunId(request.id, null)
      clearAll()
    }
    window.addEventListener('apm-csv-run-deleted', onDeleted)
    return () => window.removeEventListener('apm-csv-run-deleted', onDeleted)
  })

  // start = 0 → fresh run; start = N → continue a stopped run from row N+1,
  // keeping the results already collected
  // base -- results to continue from (defaults to the current ones)
  const runAll = async (start = 0, base = results) => {
    // read the request NOW: edits made since the runner last redrew are included
    const request = latestRequest()
    const myRun = ++runIdRef.current
    setRunning(true); abortRef.current = false
    setInterrupted(null)
    if (start === 0) { setResults([]); setExpandedRow(null) }
    // saving: a fresh run reuses a saved list that hasn't run yet, otherwise
    // starts a new saved run (so the earlier results stay in 🕐 History → CSV runs)
    if (start === 0 && rowsRef.current.length) {
      if (savedIdRef.current && !metaRef.current.done) {
        resetRunResults(savedIdRef.current).catch(onSaveErr)
        saveMeta({ done: 0, passed: 0, failed: 0, total: rowsRef.current.length, delay: delayRef.current })
      } else startSavedRun(rowsRef.current, csvHeaders, csvFile, 'running')
    } else if (start > 0 && rowsRef.current.length && !savedIdRef.current) {
      startSavedRun(rowsRef.current, csvHeaders, csvFile, 'running')
      base.slice(0, start).forEach(r => appendRunResult(savedIdRef.current, r).catch(onSaveErr))
    }
    const saveId = savedIdRef.current
    // read the row list LIVE, so IDs appended mid-run get run too
    const getRows = () => (rowsRef.current.length > 0 ? rowsRef.current : [{}])
    const all = start === 0 ? [] : [...base.slice(0, start)]
    let nPassed = all.filter(r => r.passed).length
    const progress = () => ({ done: all.length, passed: nPassed, failed: all.length - nPassed })
    // Memory guard: a run where every row returns a big response could fill
    // the app's memory (811 rows × several MB) and make it hang. Up to
    // BODY_BUDGET characters of response bodies are kept in full; after that,
    // each further row keeps the first TRIM_TO characters (status, time and
    // pass/fail are always kept, and you're told once).
    const BODY_BUDGET = 300_000_000
    const TRIM_TO = 50_000
    const bodySize = (r) => (r?.rawBody?.length || 0) + (r?.rawBodyFull?.length || 0)
    let bodyUsed = all.reduce((n, r) => n + bodySize(r), 0)
    let trimToastShown = false
    // Redraw the table at most ~10×/second (plus after waits and at the
    // end) instead of after every row -- with 1000 rows, re-rendering the
    // whole table per request was what made big runs slow.
    liveRowsRef.current = all
    let lastFlush = 0
    const flushEvery = () => (document.hidden ? 5000 : visibleRef.current ? 100 : 1000)
    const flush = (force) => { const now = Date.now(); if (force && !document.hidden || now - lastFlush > flushEvery()) { lastFlush = now; setResults([...all]) } }

    for (let i = start; i < getRows().length; i++) {
      if (abortRef.current) break
      const rv = getRows()[i]; const t0 = Date.now()
      // written BEFORE sending: if the app dies now, the next start knows
      // exactly which row was in flight
      if (saveId && savedIdRef.current === saveId) saveMeta({ status: 'running', inflight: i, total: getRows().length, delay: delayRef.current, ranAt: Date.now(), ...(i === start ? { requestSnap: snapshotRequest(request), requestName: request.name || '', method: request.method, url: request.url } : {}), ...progress() })
      let status = 0, statusText = '', passed = false, error = null, rawBody = null, rawBodyTruncated = false, rawBodyFull = undefined, rawBodyOriginalLength = 0
      let sent = null, resHeaders = {}
      let netMs = null   // the API's own time, measured where the request is made

      try {
        let url = resolve(request.url, rv)
        const en = (request.params || []).filter(p => p.enabled && p.key)
        if (en.length) {
          const qs = en.map(p => `${encodeURIComponent(p.key)}=${encodeURIComponent(resolve(p.value, rv))}`).join('&')
          url = url + (url.includes('?') ? '&' : '?') + qs
        }
        const hdrs = {}
        ;(request.headers || []).filter(h => h.enabled && h.key).forEach(h => { hdrs[h.key] = resolve(h.value, rv) })
        const auth = request.auth || {}
        if (auth.type === 'bearer' && auth.token) hdrs['Authorization'] = 'Bearer ' + resolve(auth.token, rv)
        if (auth.type === 'basic'  && auth.username) hdrs['Authorization'] = 'Basic ' + btoa(auth.username + ':' + auth.password)
        if (auth.type === 'apikey' && auth.key && auth.in === 'header') hdrs[auth.key] = auth.value

        let body = undefined
        let multipartParts = undefined
        if (!['GET', 'HEAD'].includes(request.method) && request.bodyType !== 'none') {
          if (request.bodyType === 'form') {
            // request.body is empty for form-type requests -- their data
            // lives in request.formFields instead. Checking request.body
            // alone here meant a form-type request silently sent NO body
            // at all when run through the CSV runner.
            const formPairs = (request.formFields || [])
              .filter(p => p.enabled && p.key)
              .map(p => `${encodeURIComponent(resolve(p.key, rv))}=${encodeURIComponent(resolve(p.value, rv))}`)
            if (formPairs.length) {
              body = formPairs.join('&')
              if (!Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/x-www-form-urlencoded'
            }
          } else if (request.bodyType === 'multipart') {
            // See App.jsx's own multipart handling for the full
            // reasoning -- structured parts list, no Content-Type set
            // here (the real boundary can only come from main.js's
            // encoder), file fields with nothing chosen are skipped.
            multipartParts = (request.multipartFields || [])
              .filter(f => f.enabled && f.key && (f.type === 'file' ? f.filePath : true))
              .map(f => f.type === 'file'
                ? { name: resolve(f.key, rv), isFile: true, filePath: f.filePath, fileName: f.fileName || f.filePath.split(/[\\/]/).pop() }
                : { name: resolve(f.key, rv), isFile: false, value: resolve(f.value, rv) }
              )
          } else if (request.body) {
            // keep an imported Content-Type (XML, text...) instead of forcing JSON
            if (request.bodyType === 'json' && !Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/json'
            body = resolve(request.body, rv)
          }
        }

        // remembered for ⬇ Download: exactly what this row sent
        sent = {
          method: request.method, url, headers: { ...hdrs },
          body: multipartParts ? multipartParts.map(p => (p.isFile ? `${p.name}=@${p.fileName}` : `${p.name}=${p.value}`)).join('\n') : (body ?? ''),
        }

        let d
        if (window.electronAPI?.isElectron) {
          // Routes through the Node.js main process (see
          // send-http-request in electron/main.js) instead of this
          // renderer's own fetch() -- same reasoning as App.jsx's
          // sendReq: Node's fetch has none of a browser's
          // forbidden-header restrictions (verified directly against a
          // local test server), so Origin/Referer now go through as
          // ordinary headers with no override-header translation needed
          // at all, and credential-stripping happens once, centrally, in
          // that handler instead of being duplicated here.
          const result = await window.electronAPI.sendRequest({ url, method: request.method, headers: hdrs, body: body || undefined, multipartParts: multipartParts || undefined, timeoutMs: getSavedTimeoutMs() })
          if (result.networkError) {
            throw new Error(`${result.message}${result.code ? ` (${result.code})` : ''}`)
          }
          if (typeof result.durationMs === 'number') netMs = result.durationMs
          d = { status: result.status, status_text: result.statusText, body: result.body, headers: result.headers }
        } else {
          // Browser — use Vercel proxy
          const apiUrl = getApiUrl()
          if (!apiUrl) {
            throw new Error('Backend URL not configured. Open Backend Settings (🔗 icon) and set your backend URL before running.')
          }
          // same ⏱ timeout as the desktop path, read fresh for every row
          const r = await fetch(apiUrl + '/proxy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url, method: request.method, headers: hdrs, body }), signal: AbortSignal.timeout(getSavedTimeoutMs()) })
          d = await r.json()
        }
        status = d.status; statusText = d.status_text; passed = status >= 200 && status < 300
        resHeaders = d.headers || {}
        {
          const capped = truncateResponseBody(d.body ?? null)
          rawBody = capped.body
          rawBodyTruncated = capped.truncated
          rawBodyFull = capped.truncated ? (d.body ?? null) : undefined
          rawBodyOriginalLength = capped.originalLength
        }
      } catch (e) {
        error = e.name === 'TimeoutError' ? `Request timed out after ${Math.round(getSavedTimeoutMs() / 1000)}s (⏱ timeout setting)` : e.message
        passed = false
      }

      if (runIdRef.current !== myRun) return   // cleared (or restarted) meanwhile
      let bodyTrimmed = false
      if (bodyUsed + (rawBody?.length || 0) + (rawBodyFull?.length || 0) > BODY_BUDGET && (rawBody?.length || 0) > TRIM_TO) {
        rawBody = rawBody.slice(0, TRIM_TO); rawBodyFull = undefined; rawBodyTruncated = true; bodyTrimmed = true
        if (!trimToastShown) {
          trimToastShown = true
          toast({ title: 'Large responses — keeping memory in check', description: `From row ${i + 1} on, only the first ${TRIM_TO / 1000} KB of each response body is kept so the app stays responsive. Status, time and pass/fail are kept for every row.`, status: 'info', duration: 9000, isClosable: true, position: 'bottom-right' })
        }
      }
      bodyUsed += (rawBody?.length || 0) + (rawBodyFull?.length || 0)
      const rec = { row: i + 1, rowVars: rv, status, statusText, passed, error, elapsed: netMs ?? (Date.now() - t0), wall: Date.now() - t0, rawBody, rawBodyTruncated, rawBodyFull, rawBodyOriginalLength, bodyTrimmed, sent, resHeaders }
      all.push(rec)
      if (passed) nPassed++
      if (saveId && savedIdRef.current === saveId) { appendRunResult(saveId, rec).catch(onSaveErr); metaRef.current.done = all.length }
      flush(delayRef.current > 0 || i === getRows().length - 1)
      if (delayRef.current > 0 && i < getRows().length - 1) {
        // wait in small steps so Stop / Clear take effect immediately and
        // a Delay change made during the wait is picked up straight away
        const waitStart = Date.now()
        let shownMs = -1
        while (!abortRef.current && runIdRef.current === myRun) {
          const ms = delayRef.current
          if (ms !== shownMs) { shownMs = ms; setWaiting({ ms, next: i + 2 }) }
          const left = waitStart + ms - Date.now()
          if (left <= 0) break
          await new Promise(r => setTimeout(r, Math.min(100, left)))
        }
        setWaiting(null)
      }
    }
    if (runIdRef.current === myRun) {
      liveRowsRef.current = null; setResults([...all]); setRunning(false)
      if (saveId && savedIdRef.current === saveId) saveMeta({ status: all.length >= getRows().length ? 'finished' : 'stopped', inflight: null, total: getRows().length, ranAt: Date.now(), ...progress() })
    }
  }

  const passed = results.filter(r => r.passed).length
  const failed = results.filter(r => !r.passed).length
  const totalRows = csvRows.length || (results.length ? 1 : 0)
  const canContinue = !running && results.length > 0 && results.length < csvRows.length

  // (the cleared run stays in 🕐 History → CSV runs -- nothing that ran is deleted)
  const clearResults = () => {
    abortRef.current = true
    runIdRef.current++
    setRunning(false); setWaiting(null)
    setResults([]); setExpandedRow(null); setFindAll(''); setStatusFilter('all')
    detachSaved()
  }
  // "Clear results only": same ids, as a new saved list ready to run
  const clearResultsKeepIds = () => {
    clearResults()
    startSavedRun(csvRows, csvHeaders, csvFile)
  }
  // 🗑 Clear: results AND the loaded IDs / CSV, back to an empty runner
  const clearAll = () => {
    clearResults()
    setCsvRows([]); setCsvHeaders([]); setCsvFile(null); setPasteText('')
  }
  // Stop: the request already in flight finishes first, so show "Stopping…"
  const [stopping, setStopping] = useState(false)
  useEffect(() => { if (!running) setStopping(false) }, [running])
  const stopRun = () => { abortRef.current = true; setStopping(true) }
  const resumeRun = () => { if (canContinue) runAll(results.length) }
  // after a crash: don't re-send the row that was in flight -- mark it
  // "not known" and carry on from the next one
  const skipUnknownAndResume = () => {
    if (!interrupted || interrupted.unknownRow == null || running) return
    const i = interrupted.unknownRow
    const rec = { row: i + 1, rowVars: csvRows[i] || {}, status: 0, statusText: '', passed: false, unknown: true, elapsed: 0,
      error: 'Not known — the app closed while this request was being sent; it was skipped on resume (the server may have received it)' }
    const base = [...results.slice(0, i), rec]
    if (savedIdRef.current) appendRunResult(savedIdRef.current, rec).catch(onSaveErr)
    setResults(base)
    if (base.length < csvRows.length) runAll(base.length, base)
    else { setInterrupted(null); saveMeta({ status: 'finished', inflight: null, done: base.length }) }
  }
  // Resume pressed on the minimized bar
  const lastResume = useRef(resumeSignal)
  useEffect(() => {
    if (resumeSignal === lastResume.current) return
    lastResume.current = resumeSignal
    resumeRun()
  }, [resumeSignal]) // eslint-disable-line react-hooks/exhaustive-deps

  // Clear pressed on the minimized bar
  const lastClear = useRef(clearSignal)
  useEffect(() => {
    if (clearSignal === lastClear.current) return
    lastClear.current = clearSignal
    clearAll()
  }, [clearSignal]) // eslint-disable-line react-hooks/exhaustive-deps

  // Time left = rows still to send × (average time of the last 30 rows + the
  // delay between rows). Recent rows only, so a slow first request doesn't
  // skew it; recalculated as each row finishes and counts down in between.
  const etaInfo = useMemo(() => {
    if (!running) return null
    const doneRows = results.filter(Boolean)
    if (!doneRows.length) return null
    const recent = doneRows.slice(-30)
    // whole time per row (API + the app's own work), so the estimate stays true
    const avg = recent.reduce((n, r) => n + (r.wall ?? r.elapsed ?? 0), 0) / recent.length
    const remaining = Math.max(0, totalRows - results.length)
    if (!remaining) return null
    return { ms: remaining * (avg + Math.max(0, Number(delay) || 0)), at: Date.now() }
  }, [running, results.length, totalRows, delay]) // eslint-disable-line react-hooks/exhaustive-deps

  // progress for the minimized bar -- at most ~3 updates a second (start /
  // stop / finish are sent at once), so a long run doesn't keep the rest of
  // the app busy
  const statusRef = useRef({ last: 0, timer: null, running: null })
  useEffect(() => {
    const st = { running, done: results.length, total: totalRows, passed, failed, file: csvFile, eta: etaInfo }
    const S = statusRef.current
    const send = () => { S.last = Date.now(); S.timer = null; S.running = st.running; onStatus?.(st) }
    clearTimeout(S.timer)
    if (S.running !== running || !running || Date.now() - S.last > 300) send()
    else S.timer = setTimeout(send, 300 - (Date.now() - S.last))
  }, [running, results.length, totalRows, passed, failed, csvFile, etaInfo]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => clearTimeout(statusRef.current.timer), [])
  // Closing the runner (✕, or its request being deleted) unmounts it. Before,
  // a run in progress kept sending requests invisibly in the background. Now
  // the run is stopped and saved, so it can be resumed from 🕐 History.
  const runningRef = useRef(false)
  runningRef.current = running
  useEffect(() => () => {
    if (!runningRef.current) return
    abortRef.current = true
    runIdRef.current++
    if (savedIdRef.current) saveMeta({ status: 'stopped', inflight: null })
    toast({ title: 'CSV run stopped', description: savedIdRef.current ? 'Progress is saved — reopen it from History → CSV runs to resume.' : undefined, status: 'info', duration: 4000, position: 'bottom-right' })
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <Flex flex={1} direction="column" overflow="hidden" bg="#fff">

      {/* Header bar */}
      <Flex align="center" gap={2.5} rowGap={1.5} wrap="wrap" px={4} py={2.5} borderBottom={`1px solid ${C.border}`} bg="#fff" flexShrink={0}>
        <Text fontSize="14px" fontWeight={700} color="#161828">CSV run</Text>
        <Box h="14px" w="1px" bg={C.border} />

        <Input ref={csvRef} type="file" accept=".csv" display="none" onChange={handleCSV} />
        <Button onClick={() => csvRef.current?.click()} size="xs" fontWeight="normal"
          borderWidth="1px" borderColor={C.border}
          bg={csvFile ? 'rgba(124,106,247,0.06)' : '#fff'} color={csvFile ? C.pu : '#94a3b8'}>
          {csvFile && !csvFile.startsWith('Pasted') ? '📄 ' + csvFile : '↑ Upload CSV'}
        </Button>
        <Button onClick={() => { setShowPaste(v => !v); /* first {{variable}} is preselected */ }} size="xs" fontWeight="normal"
          borderWidth="1px" borderColor={showPaste || csvFile?.startsWith('Pasted') ? C.pu : C.border}
          bg={showPaste || csvFile?.startsWith('Pasted') ? 'rgba(124,106,247,0.06)' : '#fff'}
          color={showPaste || csvFile?.startsWith('Pasted') ? C.pu : '#94a3b8'}
          title="Type or paste values (e.g. IDs), one per line, to fill a {{variable}}">
          {csvFile?.startsWith('Pasted') ? '✎ ' + csvFile : '✎ Paste list'}
        </Button>

        {csvHeaders.length > 0 && apiVars.map(v => (
          <Text key={v} as="span" fontSize="10px" fontFamily={C.mono} px={1.5} py={0.5} borderRadius="4px"
            bg={headerNames.has(v) ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.08)'}
            border={`1px solid ${headerNames.has(v) ? 'rgba(22,163,74,0.25)' : 'rgba(220,38,38,0.25)'}`}
            color={headerNames.has(v) ? C.green : C.red}
            title={headerNames.has(v) ? `Filled from the CSV column ${csvHeaders.find(h => h === v || headerAliases(h).includes(v))}` : `No CSV column for {{${v}}}`}>
            {`{{${v}}}`} {headerNames.has(v) ? '✓' : '✗'}
          </Text>
        ))}

        <Flex align="center" gap={1.5} rowGap={1.5} wrap="wrap" justify="flex-end" ml="auto">
          <Text fontSize="11px" color="#94a3b8" title="Wait this long between one request and the next (1000 = 1 second)">Delay (ms)</Text>
          <Input type="number" min={0} max={600000} step={100} value={delay} onChange={e => setDelay(Math.max(0, Math.min(600000, Number(e.target.value) || 0)))}
            title="Wait between requests, in milliseconds (1000 = 1 second, max 10 minutes)"
            w="60px" size="xs" bg="#fff" borderWidth="1px" borderColor={C.border} fontSize="11px" fontFamily={C.mono} />
          {running ? (
            <Button onClick={stopRun} isDisabled={stopping} size="sm" bg={C.red} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }} flexShrink={0}
              title={stopping ? 'Waiting for the request in flight to finish…' : 'Stop after the current request'}>
              {stopping ? '⏳ Stopping…' : '⏹ Stop'}
            </Button>
          ) : canContinue ? (
            <>
              <Button onClick={resumeRun} size="sm" bg={C.green} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }} flexShrink={0}
                title={`Run the remaining ${csvRows.length - results.length} rows (${results.length + 1}–${csvRows.length}), keeping the ${results.length} results so far`}>
                ▶ Resume · row {results.length + 1} of {csvRows.length}
              </Button>
              <Button onClick={() => runAll(0)} size="sm" variant="outline" borderColor={C.border} bg="#fff" color="#64748b" fontWeight="normal" flexShrink={0}
                title="Throw away the results and run every row again from row 1">↺ Restart</Button>
            </>
          ) : (
            <Button onClick={() => runAll(0)} size="sm" bg={C.green} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }} flexShrink={0}>
              ▶ {results.length ? 'Run again' : 'Run'} {csvRows.length > 0 ? csvRows.length + ' rows' : ''}
            </Button>
          )}
          <Menu placement="bottom-end" isLazy isOpen={dlMenu.isOpen} onOpen={dlMenu.onOpen} onClose={dlMenu.onClose}>
            <MenuButton as={Button} isDisabled={!results.length} size="sm" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }}
              title="Download the requests you triggered, with their responses — failures are at the top of the menu">
              ⬇ Download{rowSets.problems.length ? <Box as="span" ml={1.5} px={1.5} borderRadius="10px" bg="rgba(255,255,255,0.22)" fontSize="11px">{rowSets.problems.length} failed</Box> : null} ▾
            </MenuButton>
            <MenuList zIndex={600} fontSize="12px" minW="300px" maxH="70vh" overflowY="auto" boxShadow="0 8px 30px rgba(0,0,0,0.15)">
              {/* 1 · Which requests. "Errors" is one of the choices; its groups
                  (built from this run's real errors) are ticked right under it.
                  2 · one set of download buttons for whatever is chosen. */}
              <Text px={3} pt={1.5} pb={1} fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".05em">1 · Which requests</Text>
              {errGroups.length > 0 && (() => {
                const allOn = errSelCount === errGroups.length, someOn = errSelCount > 0 && !allOn
                const pickErr = () => setDlWhich('errsel')
                const row = (g) => (
                  <Flex key={g.key} as="label" align="center" gap={2} px={2.5} py={1.25} cursor="pointer" _hover={{ bg: '#f8f8fc' }}>
                    <Checkbox size="sm" colorScheme="red" isChecked={!errOff.has(g.key)} onChange={() => { toggleErr(g.key); pickErr() }} />
                    <Text flex={1} fontSize="12px" fontFamily={C.mono} color={g.isErr ? C.amber : C.red} noOfLines={1} title={g.label}>
                      {g.isErr ? '⚠ ' : ''}{g.label}
                    </Text>
                    <Text fontSize="11px" fontFamily={C.mono} color="#94a3b8">{g.idx.length}</Text>
                  </Flex>
                )
                const allRow = (
                  <Flex as="label" align="center" gap={2} px={2.5} py={1.25} cursor="pointer" _hover={{ bg: '#f8f8fc' }} borderBottom={`1px solid ${C.border}`}>
                    <Checkbox size="sm" colorScheme="red" isChecked={allOn} isIndeterminate={someOn}
                      onChange={() => { setErrOff(allOn ? new Set(errGroups.map(g => g.key)) : new Set()); pickErr() }} />
                    <Text flex={1} fontSize="12px" fontWeight={600} color="#1a1a2e" title="Tick or untick every error group at once">All error groups ({errGroups.length})</Text>
                    <Text fontSize="11px" fontFamily={C.mono} color="#94a3b8">{rowSets.problems.length}</Text>
                  </Flex>
                )
                return (
                  <>
                    <MenuOptionGroup type="radio" value={dlWhich} onChange={v => setDlWhich(v)}>
                      <MenuItemOption value="errsel" closeOnSelect={false} fontSize="12px" py={1.5}>
                        <Flex justify="space-between" gap={3}>
                          <Text color={C.red} fontWeight={600}>✗ Errors</Text>
                          <Text fontFamily={C.mono} color="#94a3b8">{errSelIdx.length}</Text>
                        </Flex>
                      </MenuItemOption>
                    </MenuOptionGroup>
                    <Box pl="34px" pr={3} pb={1.5} onKeyDown={e => e.stopPropagation()}>
                      {errGroups.length <= 3 ? (
                        <Box borderWidth="1px" borderColor={C.border} borderRadius="6px" bg="#fff">
                          {errGroups.length > 1 && allRow}{errGroups.map(row)}
                        </Box>
                      ) : (
                        <>
                          <Flex as="button" type="button" w="100%" align="center" gap={2} px={2.5} h="30px"
                            borderWidth="1px" borderColor={errListOpen ? C.pu : C.border} borderRadius="6px" bg="#fff" textAlign="left"
                            onClick={() => { setErrListOpen(v => !v); pickErr() }} aria-expanded={errListOpen}>
                            <Text flex={1} fontSize="12px" color="#1a1a2e" noOfLines={1}>
                              {allOn ? `All ${errGroups.length} kinds` : errSelCount === 0 ? 'None chosen' : `${errSelCount} of ${errGroups.length} kinds`}
                              <Text as="span" color="#94a3b8"> · {errSelIdx.length} rows</Text>
                            </Text>
                            <Box as="span" fontSize="10px" color="#94a3b8" transform={errListOpen ? 'rotate(180deg)' : ''} transition="transform .15s">▾</Box>
                          </Flex>
                          {errListOpen && (
                            <Box mt={1} borderWidth="1px" borderColor={C.border} borderRadius="6px" maxH="220px" overflowY="auto" bg="#fff">
                              {allRow}{errGroups.map(row)}
                            </Box>
                          )}
                        </>
                      )}
                      <Button size="xs" h="20px" mt={1} variant="link" color="#64748b" fontWeight="normal" fontSize="11px" isDisabled={!errSelIdx.length}
                        onClick={() => pickMany(errSelIdx)} title="Tick these rows in the table, to untick a few before downloading">☑ Tick these in the table</Button>
                    </Box>
                  </>
                )
              })()}
              <MenuOptionGroup type="radio" value={dlWhich} onChange={v => setDlWhich(v)}>
                {[
                  ...(pickedIdx.length ? [['picked', '☑ Rows you ticked', pickedIdx.length, C.pu]] : []),
                  ['all', 'All triggered', rowSets.all.length, '#1a1a2e'],
                  ['passed', '✓ Passed (2xx)', rowSets.passed.length, C.green],
                  ...(visibleIdx.length !== tableRows.length ? [['shown', '🔍 Rows shown (search / filter)', visibleIdx.filter(i => results[i]).length, C.pu]] : []),
                ].map(([k, label, n, col]) => (
                  <MenuItemOption key={k} value={k} closeOnSelect={false} isDisabled={!n} fontSize="12px" py={1.5}>
                    <Flex justify="space-between" gap={3}>
                      <Text color={col}>{label}</Text>
                      <Text fontFamily={C.mono} color="#94a3b8">{n}</Text>
                    </Flex>
                  </MenuItemOption>
                ))}
                {/* other status codes -- only when there's more than one (a lone
                    "200 OK" would just repeat "Passed") */}
                {otherCodes.length > 1 && otherCodes.map(([code, g]) => (
                  <MenuItemOption key={'code:' + code} value={'code:' + code} closeOnSelect={false} fontSize="12px" py={1}>
                    <Flex justify="space-between" gap={3}>
                      <Text fontFamily={C.mono} color={code[0] === '2' ? C.green : '#475569'}>Status {code} {g.text}</Text>
                      <Text fontFamily={C.mono} color="#94a3b8">{g.idx.length}</Text>
                    </Flex>
                  </MenuItemOption>
                ))}
              </MenuOptionGroup>
              <MenuDivider />
              <Text px={3} pb={1} fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".05em">2 · Download</Text>
              {(() => {
                const n = idxFor(dlWhich).length, isErr = dlWhich === 'errsel'
                const main = isErr ? C.red : C.pu
                const go = (f) => { dlMenu.onClose(); download(f) }
                return (
                  <Flex gap={1.5} px={3} pt={0.5} pb={1.5} align="center">
                    <Button size="xs" h="28px" flex={1} bg={main} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }} isDisabled={!n}
                      onClick={() => go('json')} title="Full request + response for each row">⬇ JSON ({n})</Button>
                    <Button size="xs" h="28px" flex={1} variant="outline" bg="#fff" color={main} borderColor={isErr ? 'rgba(220,38,38,0.45)' : 'rgba(124,106,247,0.5)'}
                      fontWeight={700} _hover={{ bg: isErr ? 'rgba(220,38,38,0.05)' : 'rgba(124,106,247,0.06)' }} isDisabled={!n}
                      onClick={() => go('csv')} title="One line per request — opens in Excel">⬇ CSV ({n})</Button>
                    <Button size="xs" h="28px" variant="ghost" color="#64748b" fontWeight="normal" isDisabled={!n}
                      onClick={() => go('bodies')} title="Only the response bodies (JSON)">Bodies</Button>
                  </Flex>
                )
              })()}
              <MenuDivider />
              <MenuItem closeOnSelect={false} onClick={() => setMaskSecrets(v => !v)} fontSize="12px" color="#64748b">
                <Box as="span" w="18px" color={C.pu}>{maskSecrets ? '☑' : '☐'}</Box>Hide tokens &amp; cookies in the file
              </MenuItem>
            </MenuList>
          </Menu>
          {(results.length > 0 || csvRows.length > 0) && (
            results.length > 0 ? (
              <Menu placement="bottom-end" isLazy>
                <MenuButton as={Button} size="sm" fontWeight="normal" borderWidth="1px" borderColor={C.border} bg="#fff" color="#64748b" flexShrink={0}>🗑 Clear ▾</MenuButton>
                <MenuList zIndex={600} fontSize="12px" minW="240px" boxShadow="0 8px 30px rgba(0,0,0,0.15)">
                  <MenuItem onClick={clearAll} fontSize="12px">🗑 Clear everything (results + {csvRows.length} IDs)</MenuItem>
                  <MenuItem onClick={clearResultsKeepIds} fontSize="12px" color="#64748b">Clear results only — keep the IDs to run again</MenuItem>
                </MenuList>
              </Menu>
            ) : (
              <Button onClick={clearAll} size="sm" fontWeight="normal" borderWidth="1px" borderColor={C.border} bg="#fff" color="#64748b" flexShrink={0}
                title={`Remove the ${csvRows.length} loaded IDs`}>🗑 Clear</Button>
            )
          )}
          {/* window controls: symbols only (names in the tooltip) */}
          <Flex gap={0.5} pl={2} ml={0.5} borderLeft={`1px solid ${C.border}`} flexShrink={0}>
            {onMinimize && (
              <Tooltip label="Minimize — show the response; the run keeps going" hasArrow openDelay={300} fontSize="11px">
                <IconButton onClick={onMinimize} aria-label="Minimize CSV runner" size="sm" w="34px" h="34px" minW="34px" variant="ghost" color="#64748b"
                  _hover={{ bg: 'rgba(20,22,40,0.06)', color: '#161828' }}
                  icon={<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M5 18h14" /></svg>} />
              </Tooltip>
            )}
            {onToggleMaximize && (
              <Tooltip label={maximized ? 'Restore — show the request editor again' : 'Maximize — use the whole area'} hasArrow openDelay={300} fontSize="11px">
                <IconButton onClick={onToggleMaximize} aria-label={maximized ? 'Restore CSV runner' : 'Maximize CSV runner'} aria-pressed={maximized}
                  size="sm" w="34px" h="34px" minW="34px" variant="ghost"
                  color={maximized ? C.pu : '#64748b'} bg={maximized ? 'rgba(124,106,247,0.10)' : 'transparent'}
                  _hover={{ bg: maximized ? 'rgba(124,106,247,0.16)' : 'rgba(20,22,40,0.06)', color: maximized ? C.pu : '#161828' }}
                  icon={maximized
                    ? <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" /></svg>
                    : <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" /></svg>} />
              </Tooltip>
            )}
            <Tooltip label="Close — a running run is stopped and saved" hasArrow openDelay={300} fontSize="11px">
              <IconButton onClick={onClose} aria-label="Close CSV runner" size="sm" w="34px" h="34px" minW="34px" variant="ghost" color="#64748b"
                _hover={{ bg: 'rgba(220,38,38,0.08)', color: C.red }}
                icon={<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18" /></svg>} />
            </Tooltip>
          </Flex>
        </Flex>
      </Flex>

      {/* Paste list panel */}
      {showPaste && (
        <Flex gap={3} px={4} py={3} borderBottom={`1px solid ${C.border}`} bg="rgba(124,106,247,0.03)" flexShrink={0} align="stretch" wrap="wrap">
          <Box flex="1 1 320px" minW={0}>
            <Textarea
              value={pasteText} onChange={e => setPasteText(e.target.value)} autoFocus
              placeholder={pasteVars.length > 1
                ? `One line per request — a value for each ticked variable, in order:\n${pasteVars.map((v, i) => `${v}${i + 1}`).join('\t')}\n${pasteVars.map((v, i) => `${v}${i + 2}`).join('\t')}\n\n(or one value per line to fill all ${pasteVars.length}; Excel columns paste as tabs)`
                : 'Paste or type values, one per line:\nADAEA1C9-4C1A-412E-84F2-F8CF27674D26\n1000123456\n1000123457\n\n(commas or tabs work too; an Excel column paste works)'}
              fontFamily={C.mono} fontSize="12px" minH="120px" maxH="240px" resize="vertical" bg="#fff" borderColor={C.border}
              onKeyDown={e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { if (sameHeaders) appendPaste(); else applyPaste() } if (e.key === 'Escape') setShowPaste(false) }}
            />
          </Box>
          <Flex direction="column" gap={2} w="250px" flexShrink={0}>
            {pasteParsed.mode === 'csv' ? (
              <Text fontSize="11px" color="#475569">
                Read as <b>CSV</b> — header fills {pasteParsed.headers.map(h => `{{${h}}}`).join(', ')}
              </Text>
            ) : (
              <Box>
                <Text fontSize="11px" color="#64748b" mb={1}>
                  {apiVars.length > 1 ? 'Values fill — tick one or more' : 'Each value fills'}
                </Text>
                {apiVars.length > 0 ? (
                  <>
                    <Wrap spacing={1}>
                      {apiVars.map(v => {
                        const on = pasteVars.includes(v), pos = pasteVars.indexOf(v) + 1
                        return (
                          <WrapItem key={v}>
                            <Button onClick={() => togglePasteVar(v)} size="xs" fontFamily={C.mono} fontWeight={on ? 700 : 'normal'} borderRadius="full"
                              borderWidth="1px" borderColor={on ? C.pu : C.border} bg={on ? 'rgba(124,106,247,0.10)' : '#fff'} color={on ? C.pu : '#64748b'}
                              _hover={{ borderColor: C.pu }} aria-pressed={on}
                              title={on ? (pasteVars.length > 1 ? `Column ${pos} — click to untick` : 'Selected') : 'Click to also fill this variable'}>
                              {on && pasteVars.length > 1 ? `${pos}. ` : on ? '✓ ' : '+ '}{`{{${v}}}`}
                            </Button>
                          </WrapItem>
                        )
                      })}
                    </Wrap>
                    {pasteVars.length > 1 && (
                      <Text fontSize="10px" color="#64748b" mt={1.5} lineHeight="1.45">
                        One value per line fills all {pasteVars.length}. Or one column each, in this order:{' '}
                        <Text as="span" fontFamily={C.mono} color="#475569">{pasteVars.join(' ⇥ ')}</Text> (tabs from Excel, or commas)
                      </Text>
                    )}
                  </>
                ) : (
                  <>
                    <Input value={pasteVar} onChange={e => setPasteVar(e.target.value.replace(/[^\w.-]/g, ''))} placeholder="id" size="sm" fontFamily={C.mono} bg="#fff" />
                    <Text fontSize="10px" color={C.amber} mt={1}>This request has no {'{{variables}}'} yet — put {`{{${pasteVar || 'id'}}}`} in its URL, params or body.</Text>
                  </>
                )}
              </Box>
            )}
            {pasteParsed.mode === 'multi' && pasteParsed.bad > 0 && (
              <Text fontSize="10px" color={C.amber}>
                {pasteParsed.bad} line{pasteParsed.bad === 1 ? '' : 's'} skipped — need 1 value or {pasteVars.length} values
              </Text>
            )}
            {pasteParsed.mode !== 'csv' && (
              <Checkbox isChecked={dedupe} onChange={e => setDedupe(e.target.checked)} size="sm" colorScheme="purple">
                <Text fontSize="11px" color="#64748b">Remove duplicates{pasteParsed.dupes ? ` (${pasteParsed.dupes} removed)` : ''}</Text>
              </Checkbox>
            )}
            <Text fontSize="11px" color={pasteParsed.rows.length ? C.green : '#94a3b8'} fontWeight={600}>
              {!pasteParsed.rows.length ? 'Nothing pasted yet'
                : sameHeaders ? `${freshRows.length} new · ${pasteParsed.rows.length - freshRows.length} already in the list (${csvRows.length} loaded)`
                : `${pasteParsed.rows.length} request${pasteParsed.rows.length === 1 ? '' : 's'} will run`}
              {(() => { const n = sameHeaders ? freshRows.length : pasteParsed.rows.length; return n > 0 && delay > 0 ? ` · ~${Math.round(Math.max(0, sameHeaders ? n : n - 1) * delay / 1000)}s of delay` : '' })()}
            </Text>
            <Flex gap={1.5} mt="auto" wrap="wrap">
              {sameHeaders ? (
                <>
                  <Button onClick={appendPaste} isDisabled={!freshRows.length} size="sm" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }} w="100%" flexShrink={0}
                    title={running ? 'Add to the end of the list — the run keeps going (Ctrl+Enter)' : 'Add to the end of the list (Ctrl+Enter)'}>
                    {freshRows.length ? `➕ Add ${freshRows.length} new` : 'No new IDs'}
                  </Button>
                  <Button onClick={applyPaste} isDisabled={!pasteParsed.rows.length} size="sm" variant="outline" borderColor={C.border} fontWeight="normal" color="#64748b" flex={1}
                    title={`Replace the whole list with these ${pasteParsed.rows.length} values${running ? ' — this stops the run' : ''} and clears results`}>
                    Replace list
                  </Button>
                </>
              ) : (
                <Button onClick={applyPaste} isDisabled={!pasteParsed.rows.length} size="sm" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }} flex={1}
                  title="Ctrl+Enter">Use {pasteParsed.rows.length || ''} values</Button>
              )}
              <Button onClick={() => setShowPaste(false)} size="sm" variant="outline" borderColor={C.border} fontWeight="normal" color="#64748b" flex={sameHeaders ? 1 : undefined}>Cancel</Button>
            </Flex>
          </Flex>
        </Flex>
      )}

      {/* Run dashboard (Concept A): big count, progress bar, and stat cards
          that double as filters; one-click download of the failures */}
      {(csvRows.length > 0 || results.length > 0) && (() => {
        const total = Math.max(tableRows.length, csvRows.length)
        const nErr = rowSets.errors.length
        const nFail = rowSets.failed.length
        const nPass = rowSets.passed.length
        const nPend = Math.max(0, total - results.length)
        const pct = (n) => (total ? (n / total) * 100 : 0)
        const statusText = running
          ? (waiting ? `Waiting ${waiting.ms >= 1000 ? (waiting.ms / 1000) + 's' : waiting.ms + 'ms'} before row ${waiting.next}…` : 'Running…')
          : results.length && results.length >= total ? 'Complete'
          : canContinue && !interrupted ? 'Stopped — press ▶ Resume to run the rest' : results.length ? '' : 'Ready'
        const statusColor = running ? '#047857' : results.length >= total && results.length ? C.green : canContinue ? C.amber : '#64748b'
        const cards = [
          ['passed', 'Passed', nPass, C.green],
          ['failed', 'Failed', nFail, C.red],
          ['error', 'Errors', nErr, C.amber],
          ['pending', 'Pending', nPend, '#475569'],
        ]
        return (
          <Flex gap={4} px={4} py={3} borderBottom={`1px solid ${C.border}`} bg="#fff" flexShrink={0} align="center" wrap="wrap">
            <Box minW="170px">
              <Flex align="baseline" gap={1.5}>
                <Text fontSize="24px" fontWeight={700} lineHeight={1.1} letterSpacing="-.02em" color="#161828">{results.length.toLocaleString()}</Text>
                <Text fontSize="15px" fontWeight={500} color="#9EA3C4">/ {total.toLocaleString()}</Text>
                <Text fontSize="12px" color="#6B6F8C" ml={1}>sent · {Math.round(pct(results.length))}%</Text>
              </Flex>
              {statusText && (
                <Flex align="center" gap={1.5} mt={0.5}>
                  {running && <Box w="7px" h="7px" borderRadius="50%" bg="#10b981" />}
                  <Text fontSize="11px" fontWeight={600} color={statusColor}>{statusText}</Text>
                </Flex>
              )}
              {running && (etaInfo
                ? <EtaText eta={etaInfo} display="block" mt={0.5} fontSize="12px" fontWeight={600} color="#4335C2" />
                : <Text fontSize="11px" color="#94a3b8" mt={0.5}>Estimating time left…</Text>)}
            </Box>
            <Box flex="1 1 200px" minW="160px">
              <Flex h="8px" borderRadius="full" overflow="hidden" bg="#ECEEF6" role="img"
                aria-label={`${nPass} passed, ${nFail} failed, ${nErr} errors, ${nPend} pending`}>
                <Box w={`${pct(nPass)}%`} bg="#10b981" transition="width .3s" />
                <Box w={`${pct(nFail)}%`} minW={nFail ? '3px' : 0} bg="#dc2626" transition="width .3s" />
                <Box w={`${pct(nErr)}%`} minW={nErr ? '3px' : 0} bg="#f59e0b" transition="width .3s" />
              </Flex>
            </Box>
            <Flex gap={2} wrap="wrap">
              {cards.map(([k, label, n, col]) => {
                const on = statusFilter === k
                return (
                  <Box key={k} as="button" type="button" onClick={() => pickFilter(on ? 'all' : k)} aria-pressed={on}
                    title={on ? 'Show all rows' : `Show only ${label.toLowerCase()} rows`}
                    textAlign="left" minW="88px" px={3} py={1.5} borderRadius="10px"
                    borderWidth={on ? '1.5px' : '1px'} borderColor={on ? C.pu : '#ECEEF6'} bg={on ? '#FBFAFF' : '#FAFBFE'}
                    _hover={{ borderColor: on ? C.pu : '#DADDEB' }} transition="border-color .12s">
                    <Text fontSize="11px" color="#6B6F8C">{label}</Text>
                    <Text fontSize="17px" fontWeight={700} color={col} fontFamily={C.mono} lineHeight={1.2}>{n.toLocaleString()}</Text>
                  </Box>
                )
              })}
            </Flex>
          </Flex>
        )
      })()}

      {/* Reopened after the app closed / the system restarted mid-run */}
      {interrupted && !running && (
        <Alert status="warning" variant="left-accent" flexShrink={0} py={2} px={4} alignItems="center" flexWrap="wrap" gap={2.5}>
          <AlertIcon boxSize="16px" mr={0} />
          <Box flex="1 1 360px" fontSize="12px">
            <AlertTitle display="inline" fontSize="12px" mr={1}>This run was cut off</AlertTitle>
            <AlertDescription display="inline">
              (the app closed or the system restarted) after row {interrupted.at} of {csvRows.length}. Rows 1–{interrupted.at} are saved.
              {interrupted.unknownRow != null && (
                <> Row {interrupted.unknownRow + 1} ({Object.entries(csvRows[interrupted.unknownRow] || {}).map(([k, v]) => `${k}=${v}`).join(', ')}) was being sent at that moment — the server may or may not have received it.</>
              )}
            </AlertDescription>
          </Box>
          <ButtonGroup size="sm" spacing={2}>
            <Button onClick={resumeRun} isDisabled={!canContinue} colorScheme="green">
              ▶ Resume from row {interrupted.at + 1}{interrupted.unknownRow != null ? ' (re-send it)' : ''}
            </Button>
            {interrupted.unknownRow != null && (
              <Button onClick={skipUnknownAndResume} variant="outline" colorScheme="orange" bg="white"
                title={`Mark row ${interrupted.unknownRow + 1} as "not known" (counted as an error) and continue from row ${interrupted.unknownRow + 2}`}>
                Skip row {interrupted.unknownRow + 1} &amp; resume
              </Button>
            )}
            <Button onClick={() => { setInterrupted(null); saveMeta({ status: 'stopped', inflight: null }) }} variant="ghost" colorScheme="orange" fontWeight="normal">Dismiss</Button>
          </ButtonGroup>
        </Alert>
      )}

      {/* Search all responses + filter */}
      {tableRows.length > 0 && (
        <Flex align="center" gap={2} px={4} py={1.5} borderBottom={`1px solid ${C.border}`} bg="#fff" flexShrink={0} wrap="wrap">
          <InputGroup size="xs" w="300px">
            <InputLeftElement pointerEvents="none" h="26px" color="#94a3b8" fontSize="11px">🔍</InputLeftElement>
            <Input value={findAll} onChange={e => setFindAll(e.target.value)} onKeyDown={e => { if (e.key === 'Escape') setFindAll('') }}
              placeholder="Search all responses (body, values, status)…" h="26px" borderRadius="6px" fontSize="11px" bg="#fff"
              borderColor={findQ && !visibleIdx.length ? 'rgba(220,38,38,0.5)' : C.border} />
          </InputGroup>
          {findQ && (
            <Text fontSize="11px" color={visibleIdx.length ? '#475569' : C.red}>
              {visibleIdx.length ? `${visibleIdx.length} of ${tableRows.length} rows match` : 'no row matches'}
            </Text>
          )}
          {findAll && <Button size="xs" variant="ghost" color="#94a3b8" fontWeight="normal" onClick={() => setFindAll('')}>✕ clear</Button>}
          {/* filtering is done with the stat cards above; show what's active */}
          {statusFilter !== 'all' && (
            <Flex ml="auto" align="center" gap={1.5} fontSize="11px" bg="#F1EFFF" color="#4335C2" borderRadius="20px" pl={2.5} pr={1} h="24px">
              Showing {{ passed: 'passed', failed: 'failed', error: 'errors', pending: 'pending' }[statusFilter] || statusFilter} only
              <Button size="xs" h="18px" minW="18px" px={1.5} variant="ghost" color="#4335C2" onClick={() => pickFilter('all')} aria-label="Show all rows">✕</Button>
            </Flex>
          )}

        </Flex>
      )}

      {/* Rows ticked in the table: download just those */}
      {pickedIdx.length > 0 && (
        <Flex align="center" gap={1.5} px={4} py={1.25} borderBottom={`1px solid ${C.border}`} flexShrink={0} wrap="wrap" fontSize="11px" bg="#F1EFFF">
          <Text fontWeight={700} color="#4335C2" mr={1}>☑ {pickedIdx.length} ticked</Text>
          <Button size="xs" h="22px" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }} onClick={() => download('json', 'picked')}
            title="Requests + responses of the ticked rows">⬇ JSON</Button>
          <Button size="xs" h="22px" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }} onClick={() => download('csv', 'picked')}
            title="One line per ticked row — opens in Excel">⬇ CSV</Button>
          <Button size="xs" h="22px" variant="outline" borderColor="#c9c2fb" bg="#fff" color="#4335C2" fontWeight="normal" onClick={() => download('bodies', 'picked')}
            title="Only the response bodies of the ticked rows">⬇ Bodies</Button>
          <Button size="xs" h="22px" variant="ghost" color="#64748b" fontWeight="normal" onClick={() => setPicked(new Set())}>✕ Untick all</Button>
          <Text ml="auto" color="#8b84c9">Shift-click ticks a range</Text>
        </Flex>
      )}

      {/* Results table */}
      <Box flex={1} overflowY="auto" ref={tableScrollRef}
        onWheel={() => { if (follow && running) setFollow(false) }}>
        {/* Start state (Concept A): two clear ways to begin a run */}
        {tableRows.length === 0 && !running && !showPaste && (
          <Flex gap={4} p={5} wrap="wrap" justify="center">
            <Box as="button" type="button" onClick={() => csvRef.current?.click()}
              flex="1 1 280px" maxW="460px" minH="170px" borderRadius="12px" borderWidth="1.5px" borderStyle="dashed" borderColor="#C9CDE3" bg="#FAFBFE"
              display="flex" flexDirection="column" alignItems="center" justifyContent="center" gap={2} px={6}
              _hover={{ borderColor: C.pu, bg: '#FBFAFF' }} transition="all .12s">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={C.pu} strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M4 20h16" /></svg>
              <Text fontSize="15px" fontWeight={700} color="#161828">Upload a CSV</Text>
              <Text fontSize="12px" color="#6B6F8C">Each column name becomes a variable, like {'{{id}}'}</Text>
            </Box>
            <Box as="button" type="button" onClick={() => { setShowPaste(true); /* first {{variable}} is preselected */ }}
              flex="1 1 280px" maxW="460px" minH="170px" borderRadius="12px" borderWidth="1px" borderColor="#E3E5F0" bg="#fff"
              display="flex" flexDirection="column" alignItems="center" justifyContent="center" gap={2} px={6}
              _hover={{ borderColor: C.pu, bg: '#FBFAFF' }} transition="all .12s">
              <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke={C.pu} strokeWidth="1.8" strokeLinecap="round" aria-hidden="true"><path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" /></svg>
              <Text fontSize="15px" fontWeight={700} color="#161828">Paste a list</Text>
              <Text fontSize="12px" color="#6B6F8C">One value per line — each one fills {apiVars[0] ? `{{${apiVars[0]}}}` : 'a variable'}</Text>
            </Box>
          </Flex>
        )}
        {tableRows.length > 0 && (
          <Box as="table" w="100%" style={{ borderCollapse: 'collapse' }}>
            <Box as="thead" position="sticky" top={0} bg="#f8f8fc" zIndex={1}>
              <Box as="tr">
                <Box as="th" w="34px" pl={3.5} pr={0} py={1.75} borderBottom={`1px solid ${C.border}`}>
                  {(() => {
                    const done = pageIdx.filter(i => results[i]), nOn = done.filter(i => picked.has(i)).length
                    return (
                      <Checkbox size="sm" colorScheme="purple" isDisabled={!done.length}
                        isChecked={done.length > 0 && nOn === done.length} isIndeterminate={nOn > 0 && nOn < done.length}
                        onChange={() => pickMany(done, nOn < done.length)}
                        title="Tick every finished row on this page" aria-label="Tick every finished row on this page" />
                    )
                  })()}
                </Box>
                {['#', 'Vars', 'Status', 'Result', 'Time'].map(h => (
                  <Box as="th" key={h} px={3.5} py={1.75} textAlign="left" fontSize="11px" color="#94a3b8" fontWeight={600} borderBottom={`1px solid ${C.border}`}>{h}</Box>
                ))}
              </Box>
            </Box>
            <Box as="tbody">
              {visibleIdx.length === 0 && (
                <Box as="tr"><Box as="td" colSpan={6} py={6} textAlign="center" fontSize="12px" color="#94a3b8">
                  No rows match{findQ ? ` "${findQ}"` : ''}{statusFilter !== 'all' ? ` with status ${statusFilter}` : ''}.
                </Box></Box>
              )}
              {pageIdx.map(i => (
                <ResultRow
                  key={i} i={i} r={results[i]} rv={results[i]?.rowVars || tableRows[i] || EMPTY}
                  isNow={!results[i] && running && i === results.length} waiting={!results[i] && running && i === results.length && !!waiting}
                  isOpen={!!results[i] && expanded.has(i)}
                  hit={hits ? hits[i] : 0} findQ={findQ}
                  onToggle={toggleRow} onDownloadRow={onDownloadRow} toast={toast}
                  isPicked={picked.has(i)} onPick={onPickRow}
                />
              ))}
            </Box>
          </Box>
        )}
      </Box>

      {/* Pager -- only this page of rows is drawn */}
      {tableRows.length > 0 && (
        <Flex align="center" gap={2} px={4} py={1.5} borderTop={`1px solid ${C.border}`} bg="#fafafe" flexShrink={0} wrap="wrap" fontSize="11px" color="#64748b">
          <Text>
            {visibleIdx.length ? `Rows ${(curPage * pageSize + 1).toLocaleString()}–${Math.min(visibleIdx.length, (curPage + 1) * pageSize).toLocaleString()} of ${visibleIdx.length.toLocaleString()}` : 'No rows'}
            {visibleIdx.length !== tableRows.length ? ` (filtered from ${tableRows.length.toLocaleString()})` : ''}
          </Text>
          <Flex align="center" gap={1}>
            <Button size="xs" h="22px" variant="ghost" onClick={() => goPage(0)} isDisabled={curPage === 0} title="First page">⏮</Button>
            <Button size="xs" h="22px" variant="ghost" onClick={() => goPage(curPage - 1)} isDisabled={curPage === 0}>◀ Prev</Button>
            <Text whiteSpace="nowrap">Page</Text>
            <Input size="xs" h="22px" w="56px" type="number" min={1} max={pageCount} value={curPage + 1} bg="#fff" fontFamily={C.mono}
              onChange={e => goPage((parseInt(e.target.value, 10) || 1) - 1)} />
            <Text whiteSpace="nowrap">of {pageCount.toLocaleString()}</Text>
            <Button size="xs" h="22px" variant="ghost" onClick={() => goPage(curPage + 1)} isDisabled={curPage >= pageCount - 1}>Next ▶</Button>
            <Button size="xs" h="22px" variant="ghost" onClick={() => goPage(pageCount - 1)} isDisabled={curPage >= pageCount - 1} title="Last page">⏭</Button>
          </Flex>
          <Flex align="center" gap={1}>
            <Text whiteSpace="nowrap">Per page</Text>
            <Select size="xs" h="22px" w="70px" value={pageSize} onChange={e => setPageSize(Number(e.target.value))} bg="#fff" borderRadius="5px">
              {[25, 50, 100, 250, 500].map(n => <option key={n} value={n}>{n}</option>)}
            </Select>
          </Flex>
          <Box flex={1} />
          <Button size="xs" h="22px" variant="outline" borderColor={C.border} bg="#fff" fontWeight="normal" color="#64748b"
            isDisabled={!pageIdx.some(i => results[i])}
            onClick={() => setExpanded(prev => new Set([...prev, ...pageIdx.filter(i => results[i])]))}
            title="Open the response of every finished row on this page">⊞ Open page responses</Button>
          <Button size="xs" h="22px" variant="outline" borderColor={C.border} bg="#fff" fontWeight="normal" color="#64748b"
            isDisabled={!expanded.size} onClick={() => setExpanded(new Set())} title="Close every open response">⊟ Close all responses</Button>
          {running && (
            <Button size="xs" h="22px" fontWeight={follow ? 700 : 'normal'} variant={follow ? 'solid' : 'outline'}
              bg={follow ? 'rgba(124,106,247,0.12)' : '#fff'} color={follow ? C.pu : '#64748b'} borderColor={C.border}
              onClick={() => setFollow(f => { if (!f) followJumpRef.current = true; return !f })}
              title={follow ? 'Stop following — the table stays where it is' : 'Jump to the row running now and keep it in view'}>
              {follow ? '● Following live' : '⤓ Follow live'}
            </Button>
          )}
        </Flex>
      )}
    </Flex>
  )
}

const EMPTY = {}

// "Content ID" → Content_ID, ContentID, content_id, contentId (+ the same
// for any header with spaces / dashes / dots), so it can be used as {{var}}
function headerAliases(h) {
  const words = String(h).split(/[^A-Za-z0-9]+/).filter(Boolean)
  if (words.length < 2 && /^\w+$/.test(h)) return []
  const camel = words.map((w, k) => (k === 0 ? w.toLowerCase() : w[0].toUpperCase() + w.slice(1).toLowerCase())).join('')
  return [...new Set([words.join('_'), words.join(''), words.join('_').toLowerCase(), words.join('').toLowerCase(), camel])].filter(a => a !== h)
}
function withAliases(rv) {
  if (!rv) return rv
  let out = null
  for (const k of Object.keys(rv)) {
    if (/^\w+$/.test(k)) continue
    out = out || { ...rv }
    for (const a of headerAliases(k)) if (!(a in out)) out[a] = rv[k]
  }
  return out || rv
}

// One table row (+ its expanded response). Memoized: during a run only the
// row that just finished re-renders, and expanding one row doesn't redraw
// the others.
const ResultRow = memo(function ResultRow({ i, r, rv, isNow, waiting, isOpen, hit, findQ, onToggle, onDownloadRow, toast, isPicked, onPick }) {
  const sc = SC(r?.status)
  return (
    <>
      <Box as="tr" data-row={i}
        onClick={() => { if (r) onToggle(i) }}
        borderBottom={isOpen ? 'none' : `1px solid ${C.border}`} cursor={r ? 'pointer' : 'default'}
        bg={isPicked ? 'rgba(124,106,247,0.07)' : isOpen ? 'rgba(124,106,247,0.03)' : isNow ? 'rgba(124,106,247,0.05)' : 'transparent'}
        opacity={r || isNow ? 1 : 0.75}
        _hover={{ bg: isPicked ? 'rgba(124,106,247,0.10)' : isOpen ? 'rgba(124,106,247,0.03)' : '#f8f8fc' }}>
        <Box as="td" w="34px" pl={3.5} pr={0} py={2}
          onClick={e => { e.stopPropagation(); if (r) onPick(i, e.shiftKey) }} cursor={r ? 'pointer' : 'default'}>
          <Checkbox size="sm" colorScheme="purple" isChecked={!!isPicked} isDisabled={!r} pointerEvents="none" tabIndex={-1}
            aria-label={`Tick row ${i + 1}`} />
        </Box>
        <Box as="td" px={3.5} py={2} fontSize="12px" color="#94a3b8" fontFamily={C.mono} w="40px" whiteSpace="nowrap">
          <Box as="span" mr={1} fontSize="10px" visibility={r ? 'visible' : 'hidden'}>{isOpen ? '▾' : '▸'}</Box>{i + 1}
          {hit > 0 && (
            <Text as="span" ml={1.5} fontSize="9.5px" fontWeight={700} bg="#fef08a" color="#713f12" borderRadius="8px" px={1.5} whiteSpace="nowrap"
              title={`${hit}${hit >= 999 ? '+' : ''} match${hit === 1 ? '' : 'es'} for "${findQ}"`}>
              {hit >= 999 ? '999+' : hit} hit{hit === 1 ? '' : 's'}
            </Text>
          )}
        </Box>
        <Box as="td" px={3.5} py={2}>
          <Flex gap={1} wrap="wrap">
            {Object.entries(rv).map(([k, v]) => (
              <Text key={k} as="span" fontSize="10px" fontFamily={C.mono} bg="rgba(124,106,247,0.06)" border="1px solid rgba(124,106,247,0.15)" borderRadius="3px" px={1.25} color={C.pu}>{k}=<b>{v}</b></Text>
            ))}
          </Flex>
        </Box>
        <Box as="td" px={3.5} py={2}>
          {r && r.status > 0
            ? <Text as="span" fontSize="11px" fontWeight={700} color={sc} bg={sc + '12'} border={`1px solid ${sc}30`} borderRadius="5px" px={2} fontFamily={C.mono} whiteSpace="nowrap">{r.status} {r.statusText}</Text>
            : <Text as="span" color="#94a3b8" fontSize="11px">—</Text>}
        </Box>
        <Box as="td" px={3.5} py={2}>
          {!r
            ? (isNow
              ? <Text as="span" fontSize="11px" fontWeight={700} color={C.pu}>{waiting ? '⏱ Waiting…' : '⏳ Running…'}</Text>
              : <Text as="span" fontSize="11px" color="#94a3b8">Pending</Text>)
            : r.error
            ? <Text as="span" fontSize="11px" fontWeight={700} color={C.red} bg="rgba(220,38,38,0.08)" border="1px solid rgba(220,38,38,0.2)" borderRadius="5px" px={2.25} py={0.75} title={r.error}>⚠ Error</Text>
            : r.passed
              ? <Text as="span" fontSize="11px" fontWeight={700} color={C.green} bg="rgba(22,163,74,0.08)" border="1px solid rgba(22,163,74,0.2)" borderRadius="5px" px={2.25} py={0.75}>✓ Passed</Text>
              : <Text as="span" fontSize="11px" fontWeight={700} color={C.red} bg="rgba(220,38,38,0.08)" border="1px solid rgba(220,38,38,0.2)" borderRadius="5px" px={2.25} py={0.75}>✗ Failed</Text>}
        </Box>
        <Box as="td" px={3.5} py={2} fontSize="11px" color="#94a3b8" fontFamily={C.mono}>{r ? `${r.elapsed}ms` : '—'}</Box>
      </Box>

      {isOpen && (
        <Box as="tr">
          <Box as="td" colSpan={6} p={0} borderBottom={`1px solid ${C.border}`}>
            <Box bg="#f8f8fc" borderTop={`1px solid ${C.border}`} px={4} py={2.5}>
              <Flex align="center" gap={2} mb={1.5}>
                <Text fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".06em">Response body</Text>
                {r.sent && (
                  <Text fontSize="10px" fontFamily={C.mono} color="#64748b" noOfLines={1} title={r.sent.url}>{r.sent.method} {r.sent.url}</Text>
                )}
                <Button onClick={e => { e.stopPropagation(); onDownloadRow(i) }} size="xs" h="20px" variant="outline" borderColor={C.border} bg="#fff" color="#64748b" fontWeight="normal"
                  title="Download this row's request + response (JSON)">⬇ Download</Button>
                {r.rawBodyTruncated && r.rawBodyFull && (
                  <Button
                    onClick={async () => {
                      const filename = `response-row${r.row}-full-${Date.now()}.json`
                      try {
                        const result = await downloadFile(filename, r.rawBodyFull)
                        if (result.cancelled) return
                        toast({ title: 'Download complete', description: `${result.name} (${(r.rawBodyOriginalLength / 1_000_000).toFixed(1)}MB) saved${result.path ? ` to ${result.path}` : ' to your Downloads folder'}.`, status: 'success', duration: 4000, isClosable: true, position: 'bottom-right' })
                      } catch (e) {
                        toast({ title: 'Download failed', description: e.message, status: 'error', duration: 5000, isClosable: true, position: 'bottom-right' })
                      }
                    }}
                    ml="auto" size="xs" fontWeight={600} borderWidth="1px" borderColor="rgba(217,119,6,0.4)" bg="#fff" color="#92400e"
                  >
                    ⚠️ Truncated -- ⬇ Download full ({(r.rawBodyOriginalLength / 1_000_000).toFixed(1)}MB)
                  </Button>
                )}
                {r.rawBodyTruncated && !r.rawBodyFull && (r.bodyTrimmed || r.savedShortened) && (
                  <Text ml="auto" fontSize="11px" color="#92400e" title="Kept short so the app stays responsive with many large responses">
                    Body shortened ({((r.rawBodyOriginalLength || 0) / 1_000_000).toFixed(1)} MB) to save memory
                  </Text>
                )}
              </Flex>
              {r.error && (
                <Text fontSize="11px" color={C.red} mb={1.5}>Error: {r.error}</Text>
              )}
              <CsvResponseBody rawBody={r.rawBody} error={r.error} initialSearch={findQ} />
            </Box>
          </Box>
        </Box>
      )}
    </>
  )
})

// Skip re-rendering when App re-renders for unrelated reasons (switching
// tabs, typing in another request, …). App builds fresh callback and env
// objects every render, so compare what matters: the request itself, the
// signals, visibility and the variable VALUES.
const shallowEq = (a, b) => {
  if (a === b) return true
  if (!a || !b) return false
  const ka = Object.keys(a), kb = Object.keys(b)
  return ka.length === kb.length && ka.every(k => a[k] === b[k])
}
// What the runner shows from its request: the name and the {{variables}} it
// uses. Typing in Params / Headers / Body changes the request object on
// every keystroke; redrawing a 500-row results table each time made typing
// lag by seconds. A run reads the latest request when it starts.
const reqViewKey = (r) => {
  if (!r) return ''
  const text = [r.url, ...(r.headers || []).map(h => h.key + ' ' + h.value), ...(r.params || []).map(x => x.key + ' ' + x.value), r.body || ''].join(' ')
  const vars = [...new Set([...text.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]))].sort().join(',')
  return `${r.id}|${r.name || ''}|${r.method || ''}|${vars}`
}
export default memo(InlineCsvRunner, (p, n) =>
  reqViewKey(p.request) === reqViewKey(n.request) && p.visible === n.visible && p.maximized === n.maximized &&
  p.clearSignal === n.clearSignal && p.resumeSignal === n.resumeSignal && p.openRun === n.openRun &&
  shallowEq(p.envVars, n.envVars) && shallowEq(p.collectionVars, n.collectionVars))
