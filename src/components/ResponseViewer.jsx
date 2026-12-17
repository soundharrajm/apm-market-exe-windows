import { useState, useEffect, useMemo, useRef, memo, lazy, Suspense } from 'react'
import { Box, Flex, Text, Input, InputGroup, InputLeftElement, InputRightElement, Button, IconButton, Spinner, useToast, Popover, PopoverTrigger, PopoverContent, PopoverBody, PopoverArrow } from '@chakra-ui/react'
import { C, SC } from '../constants.jsx'
import { MAX_RESPONSE_CHARS, downloadFile, downloadTempFile, loadFullBodyFromTempFile } from '../utils/helpers.js'
import JsonTreeView from './JsonTreeView.jsx'
import { mediaKind, findMediaUrls, findLicenceUrls, KIND_LABEL } from '../utils/media.js'
import ErrorBoundary from './ErrorBoundary.jsx'
// the video player (and Shaka) load only when ▶ play is first used
const MediaPlayer = lazy(() => import('./MediaPlayer.jsx'))
const IsolatedPlayer = lazy(() => import('./IsolatedPlayer.jsx'))
// desktop: play in a separate process (see IsolatedPlayer); browser: inline
const PlayerHost = (props) => (typeof window !== 'undefined' && window.electronAPI?.playerIsolated ? <IsolatedPlayer {...props} /> : <MediaPlayer {...props} />)
import { countMatches, buildMatchSet, countTotalLeaves, MAX_HIGHLIGHT_MATCHES, MAX_LEAVES_CHECKED } from '../searchUtils.js'

function CopyButton({ text, label = '📋 Copy' }) {
  const [copied, setCopied] = useState(false)
  const copy = () => {
    navigator.clipboard.writeText(text)
    setCopied(true)
    setTimeout(() => setCopied(false), 5000)
  }
  return (
    <Button onClick={copy} ml="auto" size="xs" fontWeight="normal" transition="all .2s"
      borderWidth="1px" borderColor={copied ? 'rgba(22,163,74,0.3)' : 'rgba(0,0,0,0.08)'}
      bg={copied ? 'rgba(22,163,74,0.06)' : '#fff'} color={copied ? '#16a34a' : '#64748b'}>
      {copied ? '✓ Copied' : label}
    </Button>
  )
}

// JSON syntax token pattern -- same classification as RequestEditor.jsx's
// request-body highlighter (keys blue, strings green, numbers amber,
// booleans purple, null red), reused here for the response body.
const JSON_TOKEN_RE = /("(?:\\u[a-fA-F0-9]{4}|\\[^u]|[^\\"])*"(\s*:)?)|\b(true|false)\b|\bnull\b|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/g
const escapeHtml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

// Builds ONE HTML string combining JSON syntax coloring with search-match
// highlighting, via a proper interval-merge (sweep over every boundary
// point from BOTH sets) rather than layering two sequential regex passes
// on top of each other -- sequential passes are unsafe here specifically:
// searching for a term like "color" would land INSIDE the style="color:..."
// attribute a prior coloring pass just generated, corrupting the markup.
// This instead finds all JSON-token ranges and all match ranges against
// the ORIGINAL plain text first, merges their boundaries, then builds
// non-overlapping, correctly-nested segments -- so nothing ever runs a
// regex over text that's already been HTML-tagged.
function buildColoredResponseHtml(text, searchTerm, currentMatchIndex) {
  const str = String(text ?? '')

  const tokenRanges = []
  let tm
  JSON_TOKEN_RE.lastIndex = 0
  while ((tm = JSON_TOKEN_RE.exec(str))) {
    const match = tm[0]
    let color = '#b45309'
    if (match[0] === '"') color = /:\s*$/.test(match) ? '#1a56db' : '#16a34a'
    else if (match === 'true' || match === 'false') color = '#7c3aed'
    else if (match === 'null') color = '#dc2626'
    tokenRanges.push({ start: tm.index, end: tm.index + match.length, color })
  }

  // Capped the same way highlightSegments is (MAX_HIGHLIGHT_MATCHES) --
  // an extremely common search term against several MB of text could
  // otherwise produce tens of thousands of match ranges.
  const matchRanges = []
  if (searchTerm) {
    const lower = str.toLowerCase()
    const term = searchTerm.toLowerCase()
    let idx = 0
    while (matchRanges.length < MAX_HIGHLIGHT_MATCHES) {
      const pos = lower.indexOf(term, idx)
      if (pos === -1) break
      matchRanges.push({ start: pos, end: pos + searchTerm.length })
      idx = pos + searchTerm.length
    }
  }

  const boundarySet = new Set([0, str.length])
  tokenRanges.forEach(r => { boundarySet.add(r.start); boundarySet.add(r.end) })
  matchRanges.forEach(r => { boundarySet.add(r.start); boundarySet.add(r.end) })
  const boundaries = [...boundarySet].sort((a, b) => a - b)

  // Both range lists are sorted and non-overlapping (regex exec and the
  // indexOf loop both proceed strictly left-to-right) -- a simple
  // forward-only pointer sweep is correct and never needs to backtrack.
  let tokenPtr = 0
  const colorAt = (p) => {
    while (tokenPtr < tokenRanges.length && tokenRanges[tokenPtr].end <= p) tokenPtr++
    const t = tokenRanges[tokenPtr]
    return (t && t.start <= p && p < t.end) ? t.color : null
  }
  let matchPtr = 0
  const matchIndexAt = (p) => {
    while (matchPtr < matchRanges.length && matchRanges[matchPtr].end <= p) matchPtr++
    const m = matchRanges[matchPtr]
    return (m && m.start <= p && p < m.end) ? matchPtr : -1
  }

  let html = ''
  for (let i = 0; i < boundaries.length - 1; i++) {
    const a = boundaries[i], b = boundaries[i + 1]
    if (a >= b) continue
    const escaped = escapeHtml(str.slice(a, b))
    const color = colorAt(a)
    const midMatchIdx = matchIndexAt(a)   // segment [a,b) is guaranteed fully in or fully out of any range, since we split at every range boundary
    let inner = color ? `<span style="color:${color}">${escaped}</span>` : escaped
    if (midMatchIdx !== -1) {
      const isCurrent = midMatchIdx === currentMatchIndex
      const extra = isCurrent
        ? 'outline:2px solid #ea580c;box-shadow:0 0 0 3px rgba(234,88,12,.35);animation:apm-match-pulse .8s ease-out 3'
        : ''
      inner = `<mark data-match-index="${midMatchIdx}" style="background:${isCurrent ? '#fb923c' : '#fef08a'};color:#1a1a2e;border-radius:3px;padding:0 2px;font-weight:${isCurrent ? 800 : 600};${extra}">${inner}</mark>`
    }
    html += inner
  }
  return html
}

// Pure text generation from the request's already-resolved shape
// ({url, method, headers: {plain object}, body: string|undefined} --
// see App.jsx's sendReq, where _req is built with auth already merged
// into headers and form fields already encoded into body). No network
// call needed for any of these -- previously this called
// getApiUrl() + '/codegen', which is ALWAYS broken in Electron (getApiUrl()
// returns null there by design, since Electron has no backend proxy to
// call at all anymore) for what's fundamentally just string formatting
// from data already available locally.
function genFetch(req) {
  const headerLines = Object.entries(req.headers || {}).map(([k, v]) => `    '${k}': '${String(v).replace(/'/g, "\\'")}'`)
  const opts = [`  method: '${req.method}'`]
  if (headerLines.length) opts.push(`  headers: {\n${headerLines.join(',\n')}\n  }`)
  if (req.body) opts.push(`  body: ${JSON.stringify(req.body)}`)
  return `fetch('${req.url}', {\n${opts.join(',\n')}\n})\n  .then(res => res.text())\n  .then(console.log)`
}

function genAxios(req) {
  const headerLines = Object.entries(req.headers || {}).map(([k, v]) => `    '${k}': '${String(v).replace(/'/g, "\\'")}'`)
  const opts = [`  method: '${req.method}'`, `  url: '${req.url}'`]
  if (headerLines.length) opts.push(`  headers: {\n${headerLines.join(',\n')}\n  }`)
  if (req.body) opts.push(`  data: ${JSON.stringify(req.body)}`)
  return `const axios = require('axios')\n\naxios({\n${opts.join(',\n')}\n})\n  .then(res => console.log(res.data))\n  .catch(console.error)`
}

function genCurl(req) {
  const parts = [`curl -X ${req.method} '${req.url}'`]
  Object.entries(req.headers || {}).forEach(([k, v]) => {
    parts.push(`  -H '${k}: ${String(v).replace(/'/g, "\\'")}'`)
  })
  if (req.body) parts.push(`  -d '${String(req.body).replace(/'/g, "\\'")}'`)
  return parts.join(' \\\n')
}

function genPython(req) {
  const headerLines = Object.entries(req.headers || {}).map(([k, v]) => `    '${k}': '${String(v).replace(/'/g, "\\'")}'`)
  const lines = ['import requests', '']
  if (headerLines.length) lines.push(`headers = {\n${headerLines.join(',\n')}\n}`)
  if (req.body) lines.push(`data = ${JSON.stringify(req.body)}`)
  const callArgs = ['f' + JSON.stringify(req.url).replace(/^"|"$/g, "'").replace(/^'|'$/g, "'")]
  if (headerLines.length) callArgs.push('headers=headers')
  if (req.body) callArgs.push('data=data')
  lines.push('', `response = requests.request('${req.method}', ${callArgs.join(', ')})`, 'print(response.text)')
  return lines.join('\n')
}

const CODEGEN = { fetch: genFetch, axios: genAxios, curl: genCurl, python: genPython }

function CodeGen({ req }) {
  const [lang, setLang] = useState('fetch')
  const code = req ? CODEGEN[lang](req) : ''

  return (
    <Flex flex={1} direction="column" overflow="hidden">
      <Flex gap={1.5} px={4} py={2} borderBottom={`1px solid ${C.border}`} flexShrink={0} align="center">
        {['fetch', 'axios', 'curl', 'python'].map(l => (
          <Button key={l} onClick={() => setLang(l)} size="xs" fontWeight="normal"
            borderWidth={lang === l ? '1.5px' : '1px'} borderColor={lang === l ? C.pu : C.border}
            bg={lang === l ? 'rgba(124,106,247,0.08)' : '#fff'} color={lang === l ? C.pu : '#64748b'}>
            {l}
          </Button>
        ))}
        <CopyButton text={code} label="📋 Copy" />
      </Flex>
      <Box as="pre" flex={1} m={0} p={4} overflowY="auto" fontSize="12px" fontWeight={600} fontFamily={C.mono} color="#1a1a2e" lineHeight={1.7} whiteSpace="pre-wrap" bg="#f8f8fc">{code || '// Select a language'}</Box>
    </Flex>
  )
}

// Memoized: typing in the request editor (or anything else that re-renders
// App) no longer re-renders a big response -- which is what made Params
// typing lag and scrolling stall with large bodies. App passes stable
// props (the response object, a boolean, a number), so a hidden tab's
// viewer or an unchanged response is skipped entirely.
export default memo(ResponseViewer)

// Small cache for the colored HTML: re-rendering for unrelated reasons
// (switching Body/Headers, toggles) reuses the last result instead of
// re-highlighting megabytes of text. Keyed by the actual inputs.
const htmlCache = new Map()
function coloredHtmlCached(text, term, idx) {
  const key = `${term}\u0000${idx}`
  let byText = htmlCache.get(text)
  if (byText && byText.has(key)) return byText.get(key)
  const html = buildColoredResponseHtml(text, term, idx)
  if (!byText) {
    if (htmlCache.size >= 6) htmlCache.delete(htmlCache.keys().next().value)
    byText = new Map(); htmlCache.set(text, byText)
  }
  if (byText.size >= 8) byText.delete(byText.keys().next().value)
  byText.set(key, html)
  return html
}

function ResponseViewer({ response, loading, elapsed }) {
  const rootRef = useRef(null)
  const toast = useToast()
  const [tab,  setTab]  = useState('body')
  // Body views: 'text' (default -- JSON neatly indented as plain text),
  // 'pretty' (shown as "tree": the collapsible JSON tree), 'raw' (exactly as
  // received), 'preview' (HTML). Text opens fastest, even for big bodies.
  const [view, setView] = useState('text')
  // Text view of JSON: Beautify (indented, default) or Minify (one line, wrapped)
  const [textFormat, setTextFormat] = useState(() => { try { return localStorage.getItem('apm_resp_format') === 'minify' ? 'minify' : 'beautify' } catch { return 'beautify' } })
  const pickFormat = (f) => { setTextFormat(f); setView('text'); try { localStorage.setItem('apm_resp_format', f) } catch { /* ignore */ } }
  const [searchTerm, setSearchTerm] = useState('')
  const [debouncedSearchTerm, setDebouncedSearchTerm] = useState('')
  const [currentMatchIndex, setCurrentMatchIndex] = useState(0)
  // Ctrl/Cmd+F jumps to this find box when you're not typing in an editor
  // (the body editor has its own find bar) and this response is on screen
  const findInputRef = useRef(null)
  // count of matches in the plain-text view, cached by (text, term): it used
  // to lowercase the WHOLE page on every redraw (each Enter / ↓), which
  // stuttered on multi-MB responses
  const countCacheRef = useRef({ text: null, term: null, count: 0 })
  useEffect(() => {
    const onKey = (e) => {
      if (e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.key.toLowerCase() !== 'f') return
      const inp = findInputRef.current
      if (!inp || inp.offsetParent === null) return
      if (document.activeElement?.closest?.('.cm-editor, [role="dialog"]')) return
      e.preventDefault(); inp.focus(); inp.select()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  // Which ~3MB slice of a TRUNCATED response's full body is currently
  // being viewed in-app, as an alternative to only ever downloading the
  // rest as a file. Paging through PLAIN TEXT is safe regardless of how
  // large the full response is -- one big text node, not one React
  // component per array item, which is what actually crashed/froze the
  // renderer before (see JsonTreeView.jsx's entry cap and
  // truncateResponseBody in helpers.js for the two things THAT fixed).
  // Only meaningful for a response that's actually truncated; unused
  // (stays 0, single implicit page) otherwise.
  const [page, setPage] = useState(0)
  useEffect(() => { setPage(0) }, [view])   // each view pages its own text
  // Lets the whole tree open at once without needing to search for
  // something first -- reuses the exact same override mechanism as the
  // search-driven auto-expand (hasMatchInside in JsonTreeView.jsx), so
  // the 500-item-per-level cap still applies regardless and this stays
  // crash-safe even fully expanded.
  // expandAllSignal is a ONE-TIME trigger, not a persistent override --
  // each click increments version and sets action, which every node
  // reacts to exactly once (see the effect in JsonTreeView.jsx) before
  // going back to its own independent state. lastGlobalAction is purely
  // for this button's own label between clicks; it doesn't affect the
  // tree at all by itself. Previously a single persistent boolean stayed
  // permanently applied, which silently blocked individual per-node
  // clicks from having any visible effect while it was active.
  const [expandAllSignal, setExpandAllSignal] = useState({ action: null, version: 0 })
  const [lastGlobalAction, setLastGlobalAction] = useState(null)
  // How large a truncated response's FULL body can be before attempting
  // to JSON.parse it entirely for tree view (see canParseFullTree below).
  // Persisted so it survives restarts, and editable from the UI (the
  // gear icon next to view mode) instead of needing a code change every
  // time it needs adjusting -- 200MB was measured directly as safe
  // (JSON.parse of a realistic 115MB payload: 723ms, ~330MB heap), but
  // machines/response shapes vary, so this is a tunable ceiling, not a
  // fixed law.
  const [treeParseLimitMB, setTreeParseLimitMB] = useState(() => parseInt(localStorage.getItem('apm_tree_parse_limit_mb') || '200'))
  const [showTreeLimitSetting, setShowTreeLimitSetting] = useState(false)
  // The full body of a response too large to have crossed IPC in one
  // piece (see fullBodyTempFile) doesn't exist in memory at all until
  // explicitly reconstructed via loadFullBodyFromTempFile -- this holds
  // that result once loaded, separate from response.fullBody (which is
  // only ever populated for the smaller, already-in-memory case).
  const [manuallyLoadedFullBody, setManuallyLoadedFullBody] = useState(null)
  const [isLoadingFullBody, setIsLoadingFullBody] = useState(false)
  const [loadFullBodyProgress, setLoadFullBodyProgress] = useState(0)

  // This component is NOT remounted when switching between requests --
  // it's the same instance the whole time, just receiving a different
  // `response` prop. Without this, an active search (and its automatic
  // "keep searching deeper" loop, and the toast that eventually fires
  // from it) started while looking at ONE response would keep running
  // in the background even after switching to look at a COMPLETELY
  // DIFFERENT response -- surfacing a confusing, mismatched notification
  // for data that isn't even on screen anymore. Clearing the search term
  // itself here is deliberate too: a term meant for the OLD response's
  // data has no meaning against the new one.
  useEffect(() => {
    setSearchTerm('')
    setDebouncedSearchTerm('')
    setCapMultiplier(1)
    setIsSearchingFurther(false)
    hasAnnouncedRef.current = false
    setPage(0)
    setManuallyLoadedFullBody(null)
    setIsLoadingFullBody(false)
    setLoadFullBodyProgress(0)
  }, [response])

  // Tree view is the default experience regardless of response size --
  // for a response whose full body only exists in a temp file (too
  // large to have crossed IPC in one piece), this automatically
  // reconstructs it via the same bounded, chunked reads the manual
  // button used to require a click for. Still never one giant transfer
  // -- reading happens in 5MB pieces across many small IPC calls, same
  // safety property as before, just triggered on its own instead of
  // waiting for the person to ask for it explicitly.
  useEffect(() => {
    if (!response?.fullBodyTempFile) return
    let cancelled = false
    setIsLoadingFullBody(true)
    setLoadFullBodyProgress(0)
    loadFullBodyFromTempFile(response.fullBodyTempFile, response.originalLength, (pct) => {
      if (!cancelled) setLoadFullBodyProgress(pct)
    })
      .then(full => { if (!cancelled) setManuallyLoadedFullBody(full) })
      .catch(e => {
        if (!cancelled) {
          toast({ title: "Couldn't load full response", description: e.message, status: 'error', duration: 5000, isClosable: true, position: 'bottom-right' })
        }
      })
      .finally(() => { if (!cancelled) setIsLoadingFullBody(false) })
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [response])

  // Typing only fills the box; the search (scanning the response and
  // highlighting every match) starts when you press Enter. Enter again =
  // next match, Shift+Enter = previous. Clearing the box clears the search.
  useEffect(() => { if (!searchTerm) setDebouncedSearchTerm('') }, [searchTerm])

  // Reset back to the first match whenever the search term itself changes --
  // an old index from a previous, different search wouldn't correspond to
  // anything meaningful in the new set of matches.
  useEffect(() => { setCurrentMatchIndex(0) }, [debouncedSearchTerm])

  // How many multiples of the base caps (MAX_HIGHLIGHT_MATCHES,
  // MAX_LEAVES_CHECKED) to actually search with -- starts at 1 (the
  // normal bounded search), bumped by the "Search further" button when
  // either cap was hit and there might be more beyond it. Reset back to 1
  // on a new search term, rather than carrying over a previous search's
  // expanded range to an unrelated one.
  const [capMultiplier, setCapMultiplier] = useState(1)
  const [isSearchingFurther, setIsSearchingFurther] = useState(false)
  useEffect(() => { setCapMultiplier(1); setIsSearchingFurther(false); hasAnnouncedRef.current = false }, [debouncedSearchTerm])

  // Auto-scrolls to the first match as soon as typing a search term
  // actually produces one -- previously nothing scrolled anywhere at all
  // until Next (›) was clicked manually once, even though the "N of M"
  // count already implied a match existed somewhere. Deliberately placed
  // here alongside the other hooks (before this component's early
  // returns for loading/no-response below) rather than near matchCount's
  // own computation further down -- a hook placed after an early return
  // would be conditionally skipped on some renders, which React disallows.
  useEffect(() => {
    if (!debouncedSearchTerm) return
    // scrollToMatch is declared further below in this same render, but
    // its actual CALL happens once this effect's callback runs (after
    // the whole component function has finished executing for this
    // render) -- by then scrollToMatch already exists in this render's
    // closure, so referencing something declared "later" in the
    // function body is safe here.
    scrollToMatch(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [debouncedSearchTerm])

  // Scrolls a specific match (by its data-match-index, assigned in
  // JsonTreeView/HighlightedText) into view. Without this, a match count
  // alone is close to useless on a large response -- "3 matches" doesn't
  // help if there's no way to actually reach them without manually
  // scrolling through everything looking for a highlight that might be
  // one screen down or fifty.
  const scrollToMatch = (index, attemptsLeft = 5) => {
    // scoped to THIS viewer -- every open tab has its own (hidden) viewer
    const el = (rootRef.current || document).querySelector(`mark[data-match-index="${index}"]`)
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'center' })
      return
    }
    // Not in the DOM yet -- most likely because the containers that need
    // to auto-expand to reveal it (the hasMatchInside rule in
    // JsonTreeView.jsx) haven't finished re-rendering. Retries a few
    // times with a growing delay rather than giving up after one
    // attempt, since a single 0ms timeout isn't a reliable guarantee
    // React has actually committed and painted a potentially large
    // expand before that fires.
    if (attemptsLeft > 0) {
      setTimeout(() => scrollToMatch(index, attemptsLeft - 1), 120)
    }
  }

  const goToMatch = (delta) => {
    if (matchCount === 0) return
    const next = (currentMatchIndex + delta + matchCount) % matchCount
    setCurrentMatchIndex(next)
    scrollToMatch(next)
  }

  // Auto-switch the body view based on the response's actual Content-Type,
  // instead of requiring a manual click on "preview" every time an HTML
  // response comes back. Only touches `view` (pretty/raw/preview), not
  // `tab` -- if the user is looking at Headers/Cookies/Code when a new
  // response arrives, this doesn't yank them back to Body; it only decides
  // what to show once they're there.
  useEffect(() => {
    if (!response) return
    const headers = response.headers || {}
    const contentTypeKey = Object.keys(headers).find(k => k.toLowerCase() === 'content-type')
    const contentType = (contentTypeKey ? headers[contentTypeKey] : '') || ''
    setView(mediaKind(response._req?.url, contentType, response.body) ? 'play'
      : contentType.toLowerCase().includes('html') ? 'preview' : 'text')
    setPage(0)
  }, [response])

  // Placed BEFORE the early returns below -- useMemo (a hook) can't be
  // called conditionally or after an early return without violating
  // rules of hooks, so the !response case is guarded INSIDE the callback
  // instead of relying on the early return to prevent this from running.
  const { parsedJson, pretty, canParseFullTree } = useMemo(() => {
    if (!response) return { parsedJson: null, pretty: '', canParseFullTree: false }
    // 200MB default, not 20MB: measured directly against a realistic
    // 115MB catalog payload (the exact shape/size that prompted raising
    // this) -- JSON.parse took 723ms, ~330MB of heap for the resulting
    // object. A brief, one-time pause for a deliberate click is a
    // reasonable trade for getting real collapsible tree structure
    // instead of only flat colored text with no expand/collapse arrows
    // at all. Now a tunable setting (treeParseLimitMB, see state above)
    // rather than a fixed constant, editable via the gear icon in the
    // toolbar.
    const MAX_TREE_PARSE_CHARS = treeParseLimitMB * 1_000_000
    // Either an in-memory fullBody (the smaller, under-IPC_TRANSFER_CAP
    // case) OR a manually reconstructed one (opted into via the button
    // below, for a response whose full body only exists in a temp file)
    // -- both are equally valid, complete bodies once available.
    const effectiveFullBody = manuallyLoadedFullBody || response.fullBody
    const canParse = response.truncated && effectiveFullBody && effectiveFullBody.length <= MAX_TREE_PARSE_CHARS
    let parsed = null, prettyStr = response.body
    try {
      parsed = JSON.parse(canParse ? effectiveFullBody : response.body)
      prettyStr = JSON.stringify(parsed, null, 2)
    } catch {}
    return { parsedJson: parsed, pretty: prettyStr, canParseFullTree: canParse }
  }, [response, treeParseLimitMB, manuallyLoadedFullBody])

  const minifiedJson = useMemo(() => {
    if (parsedJson === null || textFormat !== 'minify') return null
    try { return JSON.stringify(parsedJson) } catch { return null }
  }, [parsedJson, textFormat])

  // ▶ play: is the response itself a manifest / media file, or does it
  // contain links to some (e.g. a content API listing manifest URLs)?
  const media = useMemo(() => {
    if (!response) return { self: null, links: [] }
    const h = response.headers || {}
    const ctKey = Object.keys(h).find(k => k.toLowerCase() === 'content-type')
    const self = mediaKind(response._req?.url, ctKey ? h[ctKey] : '', response.body)
    const links = self ? [] : findMediaUrls(response.body, parsedJson)
    // licence / FairPlay certificate URLs in the same response (playback /
    // authorize APIs return them next to the stream URL) -- the DRM panel uses them
    const licences = links.length ? findLicenceUrls(response.body, parsedJson) : []
    return { self, links, licences }
  }, [response, parsedJson])
  const hasMedia = !!(media.self || media.links.length)

  // Tree-mode match info -- computed ONCE per (parsedJson,
  // debouncedSearchTerm, capMultiplier), NOT on every render (clicking
  // Next/Prev only changes currentMatchIndex, which has nothing to do
  // with how many matches exist or which containers need to stay
  // expanded). Powers both the match count shown and JsonTreeView's
  // auto-expand (via matchSet, passed down as a prop). capMultiplier
  // scales BOTH underlying caps together (matches-found, leaves-checked)
  // -- see the "Search further" button below, which is what actually
  // increments it in response to either cap being hit.
  // ONE-TIME per response (not per search, not per "Search further"
  // click) -- gives the actual denominator for showing real progress
  // ("checked X of Y") instead of an indefinite "click again" with no
  // sense of scale. Independent of debouncedSearchTerm/capMultiplier
  // entirely, so typing in the search box or clicking Search further
  // never triggers this to recompute.
  const totalLeafCount = useMemo(() => (parsedJson !== null ? countTotalLeaves(parsedJson) : 0), [parsedJson])

  const treeMatchInfo = useMemo(() => {
    if (!debouncedSearchTerm || parsedJson === null) {
      return { count: 0, cappedByMatches: false, cappedByLeaves: false, matchSet: new WeakSet(), leavesChecked: 0 }
    }
    const matchCap = MAX_HIGHLIGHT_MATCHES * capMultiplier
    const leafCap = MAX_LEAVES_CHECKED * capMultiplier
    const countResult = countMatches(parsedJson, debouncedSearchTerm, matchCap, leafCap)
    const setResult = buildMatchSet(parsedJson, debouncedSearchTerm, matchCap, leafCap)
    return {
      count: countResult.count,
      // Either computation independently hitting its own cap counts as
      // "capped overall" -- they walk the same data with the same caps,
      // but a match/leaf landing in a slightly different spot in one
      // pass vs. the other (due to how each accumulates counts) could in
      // principle diverge right at the boundary; treating either as
      // authoritative for "there might be more" errs toward showing the
      // "Search further" option rather than silently hiding it.
      cappedByMatches: countResult.cappedByMatches || setResult.cappedByMatches,
      cappedByLeaves: countResult.cappedByLeaves || setResult.cappedByLeaves,
      matchSet: setResult.matchSet,
      // The larger of the two -- same reasoning as cappedBy* above, this
      // is what actually powers the "checked X of Y" progress display.
      leavesChecked: Math.max(countResult.leavesChecked, setResult.leavesChecked),
    }
  }, [parsedJson, debouncedSearchTerm, capMultiplier])

  // Automatically keeps searching deeper on its own -- no more manual
  // "Search further" clicks. Each step still uses the same deferred-tick
  // pattern (setTimeout before incrementing capMultiplier) so React gets
  // a chance to paint the live percentage badge between steps rather
  // than the whole multi-step climb blocking as one giant synchronous
  // stretch. Stops automatically once EITHER the cap clears (nothing
  // left to search, real total already known) OR the entire response
  // has been checked (leavesChecked >= totalLeafCount) -- whichever
  // comes first -- and fires exactly ONE notification at that point,
  // not one per intermediate step.
  const hasAnnouncedRef = useRef(false)
  useEffect(() => {
    if (!debouncedSearchTerm || totalLeafCount === 0) {
      hasAnnouncedRef.current = false
      return
    }
    const stillCapped = treeMatchInfo.cappedByMatches || treeMatchInfo.cappedByLeaves
    const fullyChecked = treeMatchInfo.leavesChecked >= totalLeafCount

    if (stillCapped && !fullyChecked) {
      // More to check and nothing's stopped it -- schedule the next
      // step automatically, same one-tick defer as before so the
      // percentage badge actually gets a chance to paint in between.
      // Reset the announce-guard here too: this is explicitly NOT a
      // terminal state, so whatever gets reached later still needs to
      // announce.
      setIsSearchingFurther(true)
      hasAnnouncedRef.current = false
      const t = setTimeout(() => setCapMultiplier(m => m + 1), 120)
      return () => clearTimeout(t)
    }

    // Terminal state reached (either genuinely done, or checked
    // everything there is to check) -- announce exactly once. Guarded
    // purely by hasAnnouncedRef (NOT by comparing capMultiplier to a
    // previous value) so this correctly fires even when the very FIRST
    // pass already lands on a terminal state with no auto-increment
    // needed at all -- very plausible for a genuinely absent term,
    // which is exactly the "No data found" case this exists for.
    setIsSearchingFurther(false)
    if (!hasAnnouncedRef.current) {
      hasAnnouncedRef.current = true
      if (treeMatchInfo.count === 0) {
        toast({
          title: 'No data found',
          description: `Checked the entire response (${totalLeafCount.toLocaleString()} values) -- "${debouncedSearchTerm}" doesn't appear anywhere.`,
          status: 'warning', duration: 5000, isClosable: true, position: 'bottom-right',
        })
      } else {
        toast({
          title: `Found ${treeMatchInfo.count}${treeMatchInfo.cappedByMatches ? '+' : ''} matches`,
          description: fullyChecked ? 'That covers the entire response.' : 'Search complete.',
          status: 'success', duration: 5000, isClosable: true, position: 'bottom-right',
        })
      }
    }
  }, [capMultiplier, treeMatchInfo, totalLeafCount, debouncedSearchTerm])

  if (loading) return (
    <Flex flex={1} align="center" justify="center" direction="column" gap={3}>
      <Spinner thickness="3px" speed="0.8s" color={C.pu} emptyColor="rgba(124,106,247,0.2)" w="36px" h="36px" />
      <Text fontSize="12px" color="#94a3b8">Sending…</Text>
    </Flex>
  )

  if (!response) return (
    <Flex flex={1} align="center" justify="center" direction="column" gap={2} color="#cbd5e1">
      <Box fontSize="44px">⚡</Box>
      <Text fontSize="13px" m={0}>Send a request to see the response</Text>
    </Flex>
  )

  const sc   = SC(response.status)
  const hdrs = Object.entries(response.headers || {})

  // Which text is actually on screen right now -- page 0 of a truncated
  // response is identical to response.body (both are exactly the first
  // MAX_RESPONSE_CHARS characters), so this only diverges from the old
  // behavior once the person clicks to a later page.
  const effectiveFullBodyForPaging = manuallyLoadedFullBody || response.fullBody
  // Text view pages through the INDENTED JSON; Raw pages through the body
  // exactly as received (the full body when it was truncated).
  const isTextJson = view === 'text' && parsedJson !== null
  const minified = isTextJson && textFormat === 'minify' ? minifiedJson : null
  const pagedSource = isTextJson ? (minified ?? pretty)
    : (response.truncated && effectiveFullBodyForPaging) ? effectiveFullBodyForPaging
    : null
  const pageCount = pagedSource ? Math.max(1, Math.ceil(pagedSource.length / MAX_RESPONSE_CHARS)) : 1
  const pageText = (view === 'pretty' && parsedJson !== null)
    ? pretty   // tree view shows the COMPLETE structure, not a page of it -- Copy should match that, not an arbitrary byte-slice
    : pagedSource
      ? pagedSource.slice(page * MAX_RESPONSE_CHARS, (page + 1) * MAX_RESPONSE_CHARS)
      : response.body

  // NOTE: for a truncated response, the RAW-text branch only searches
  // the CURRENT page -- a match sitting on a different page won't be
  // found until you page to it. Searching the full response at once
  // would mean re-introducing exactly the large-string-processing cost
  // this whole pagination feature exists to avoid. The tree branch
  // (treeMatchInfo, computed above) has no such page limitation -- it
  // searches the ENTIRE parsed structure, just capped by match/leaf
  // count instead of by page.
  //
  // Uses debouncedSearchTerm, not the raw searchTerm the Input is bound
  // to -- this is the actual fix for the freeze: without debouncing, this
  // whole computation re-ran on every single keystroke against however
  // much text is on screen. Capped at MAX_HIGHLIGHT_MATCHES (matching
  // highlightSegments' own cap) so the count shown never promises more
  // navigable matches than are actually rendered as <mark> elements.
  const rawMatchCount = !debouncedSearchTerm ? 0
    : (view === 'pretty' && parsedJson !== null)
      ? treeMatchInfo.count
      : (() => {
          const c = countCacheRef.current
          if (c.text === pageText && c.term === debouncedSearchTerm) return c.count
          const text = pageText.toLowerCase()
          const term = debouncedSearchTerm.toLowerCase()
          let count = 0, idx = 0
          if (term) while (count < MAX_HIGHLIGHT_MATCHES) {
            const pos = text.indexOf(term, idx)
            if (pos === -1) break
            count++; idx = pos + term.length
          }
          countCacheRef.current = { text: pageText, term: debouncedSearchTerm, count }
          return count
        })()
  const matchCount = Math.min(rawMatchCount, MAX_HIGHLIGHT_MATCHES * capMultiplier)
  const isTreeMode = view === 'pretty' && parsedJson !== null
  const matchCountIsCapped = isTreeMode ? treeMatchInfo.cappedByMatches : rawMatchCount >= MAX_HIGHLIGHT_MATCHES
  const matchCountCappedByLeaves = isTreeMode && treeMatchInfo.cappedByLeaves

  const tabBtnProps = (t) => ({
    borderWidth: tab === t ? '1.5px' : '1px',
    borderColor: tab === t ? C.pu : C.border,
    bg: tab === t ? 'rgba(124,106,247,0.08)' : '#fff',
    color: tab === t ? C.pu : '#64748b',
  })

  return (
    <Flex ref={rootRef} flex={1} direction="column" overflow="hidden">
      {/* Status bar */}
      <Flex gap={3.5} align="center" px={4} py={2.25} borderBottom={`1px solid ${C.border}`} bg="#f8f8fc" flexShrink={0}>
        <Text fontSize="13px" fontWeight={700} color={sc} bg={sc + '15'} border={`1px solid ${sc}35`} borderRadius="6px" px={2.5} py={0.75} fontFamily={C.mono}>{response.status} {response.statusText}</Text>
        <Text fontSize="12px" color="#94a3b8">{elapsed}ms</Text>
        <Text fontSize="12px" color="#94a3b8">{response.size}</Text>
        {/* a response kept from an earlier session: say when it arrived */}
        {response.savedAt && (
          <Text fontSize="11px" color="#64748b" bg="#eef0f6" borderRadius="10px" px={2} py="1px" whiteSpace="nowrap"
            title={response.fullBodyLost ? 'Saved from an earlier session. Only the part shown here was kept for this large response — send again for the full body.' : 'Saved from an earlier session'}>
            🕘 {new Date(response.savedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}
            {response.fullBodyLost ? ' · partial' : ''}
          </Text>
        )}
        <Flex ml="auto" gap={1.5}>
          {[['body', 'Body'], ['headers', `Headers (${hdrs.length})`], ['cookies', 'Cookies'], ['code', 'Code']].map(([t, label]) => (
            <Button key={t} onClick={() => setTab(t)} size="xs" fontWeight={600} {...tabBtnProps(t)}>{label}</Button>
          ))}
        </Flex>
      </Flex>

      {/* Truncation notice -- response.truncated/originalLength are set in
          App.jsx's sendReq (see truncateResponseBody in helpers.js): a
          response body over ~3MB gets cut before it's ever JSON.parse'd
          or tree-rendered, since fully doing either to a genuinely huge
          body (a large catalog feed, in practice) is what crashes/freezes
          the renderer. Shown visibly rather than silently truncating, so
          it's clear why the body looks cut off instead of it looking like
          a bug. */}
      {response.truncated && (
        <Flex align="center" gap={2} px={4} py={1.5} bg="rgba(217,119,6,0.08)" borderBottom="1px solid rgba(217,119,6,0.25)" flexShrink={0}>
          <Text fontSize="12px">⚠️</Text>
          <Text fontSize="12px" color="#92400e">
            {canParseFullTree && parsedJson !== null
              ? <>Response is {(response.originalLength / 1_000_000).toFixed(1)}MB -- Pretty shows the full tree structure; Raw text is paginated (page {page + 1} of {pageCount}).</>
              : <>Response truncated -- showing page {page + 1} of {pageCount} ({(response.originalLength / 1_000_000).toFixed(1)}MB total). Use the page controls below to see the rest, or download the full file.</>}
          </Text>
          {isLoadingFullBody && (
            <Flex align="center" gap={1.5} fontSize="12px" fontWeight={600} color="#92400e">
              <Spinner size="xs" thickness="2px" speed="0.7s" />
              Building tree view… {loadFullBodyProgress}%
            </Flex>
          )}
          {(response.fullBody || response.fullBodyTempFile) && (
            <Button
              onClick={async () => {
                const filename = `response-full-${Date.now()}.json`
                try {
                  const result = response.fullBodyTempFile
                    ? await downloadTempFile(filename, response.fullBodyTempFile)
                    : await downloadFile(filename, response.fullBody)
                  if (result.cancelled) return   // no toast -- nothing happened, no need to announce that
                  toast({
                    title: 'Download complete',
                    description: `${result.name} (${(response.originalLength / 1_000_000).toFixed(1)}MB) saved${result.path ? ` to ${result.path}` : ' to your Downloads folder'}.`,
                    status: 'success', duration: 4000, isClosable: true, position: 'bottom-right',
                  })
                } catch (e) {
                  toast({ title: 'Download failed', description: e.message, status: 'error', duration: 5000, isClosable: true, position: 'bottom-right' })
                }
              }}
              ml="auto" size="xs" fontWeight={600}
              borderWidth="1px" borderColor="rgba(217,119,6,0.4)" bg="#fff" color="#92400e"
            >
              ⬇ Download full response ({(response.originalLength / 1_000_000).toFixed(1)}MB)
            </Button>
          )}
        </Flex>
      )}

      {/* Body */}
      {tab === 'body' && (
        <Flex flex={1} direction="column" overflow="hidden">
          <Flex gap={1.5} px={4} py={1.75} borderBottom={`1px solid ${C.border}`} flexShrink={0} align="center">
            {[['text', 'Text', 'JSON as plain text — Beautify or Minify it'], ['pretty', 'Tree', 'Collapsible JSON tree'], ['raw', 'Raw', 'Exactly as received'], ['preview', 'Preview', 'Render HTML'],
              ...(hasMedia ? [['play', media.self ? `▶ play ${KIND_LABEL[media.self]}` : `▶ play (${media.links.length})`, media.self ? 'Play this stream / file' : 'Play the media links found in this response']] : []),
            ].map(([v, label, tip]) => (
              <Button key={v} onClick={() => setView(v)} size="xs" fontWeight="normal" title={tip}
                isDisabled={v === 'pretty' && parsedJson === null}
                borderWidth={view === v ? '1.5px' : '1px'} borderColor={view === v ? C.pu : C.border}
                bg={view === v ? 'rgba(124,106,247,0.06)' : '#fff'} color={view === v ? C.pu : '#64748b'}>
                {label}
              </Button>
            ))}
            {/* Beautify / Minify (JSON responses) -- shown in the Text view */}
            {parsedJson !== null && (
              <Flex ml={1} pl={2} borderLeft={`1px solid ${C.border}`} gap={1.5}>
                {[['beautify', '✨ Beautify', 'Indented, easy to read'], ['minify', 'Minify', 'Everything on one line (wrapped)']].map(([f, label, tip]) => {
                  const on = view === 'text' && textFormat === f
                  return (
                    <Button key={f} onClick={() => pickFormat(f)} size="xs" fontWeight="normal" title={tip} aria-pressed={on}
                      borderWidth={on ? '1.5px' : '1px'} borderColor={on ? C.pu : C.border}
                      bg={on ? 'rgba(124,106,247,0.06)' : '#fff'} color={on ? C.pu : '#64748b'}>
                      {label}
                    </Button>
                  )
                })}
              </Flex>
            )}
            {view === 'pretty' && parsedJson !== null && (
              <Button
                onClick={() => {
                  const nextAction = lastGlobalAction === 'expand' ? 'collapse' : 'expand'
                  setLastGlobalAction(nextAction)
                  setExpandAllSignal(prev => ({ action: nextAction, version: prev.version + 1 }))
                }}
                title="Expand/collapse every node at once (still capped at 500 items per level for safety) -- individual nodes can still be toggled separately afterward"
                size="xs" fontWeight="normal"
                borderWidth="1px" borderColor={lastGlobalAction === 'expand' ? C.pu : C.border}
                bg={lastGlobalAction === 'expand' ? 'rgba(124,106,247,0.06)' : '#fff'} color={lastGlobalAction === 'expand' ? C.pu : '#64748b'}
              >
                {lastGlobalAction === 'expand' ? '▾ Collapse All' : '▸ Expand All'}
              </Button>
            )}
            <Popover isOpen={showTreeLimitSetting} onClose={() => setShowTreeLimitSetting(false)} placement="bottom-start">
              <PopoverTrigger>
                <IconButton
                  aria-label="Tree view size limit setting"
                  title={`Pretty view will fully parse a truncated response up to ${treeParseLimitMB}MB before falling back to Raw-only. Click to change.`}
                  icon={<span>⚙</span>}
                  onClick={() => setShowTreeLimitSetting(v => !v)}
                  size="xs" variant="ghost" color="#94a3b8"
                />
              </PopoverTrigger>
              <PopoverContent w="280px" borderWidth="1.5px" borderColor={C.border} borderRadius="10px" boxShadow="0 8px 24px rgba(0,0,0,0.12)">
                <PopoverArrow />
                <PopoverBody p={3.5}>
                  <Text fontSize="11px" fontWeight={700} color="#64748b" mb={1.5} textTransform="uppercase" letterSpacing=".05em">
                    Tree View Size Limit
                  </Text>
                  <Text fontSize="11px" color="#94a3b8" mb={2.5} lineHeight={1.5}>
                    A truncated response gets fully parsed for Pretty/tree view (with real
                    collapse arrows) only up to this size. Larger responses fall back to
                    Raw-only. Bigger limits mean a longer one-time parse pause.
                  </Text>
                  <Flex align="center" gap={2}>
                    <Input
                      type="number" min={1} max={2000}
                      value={treeParseLimitMB}
                      onChange={e => {
                        const n = Math.max(1, parseInt(e.target.value) || 200)
                        setTreeParseLimitMB(n)
                        localStorage.setItem('apm_tree_parse_limit_mb', n)
                      }}
                      size="sm" borderWidth="1.5px" borderColor={C.border} fontSize="13px" color="#1a1a2e"
                    />
                    <Text fontSize="12px" color="#64748b" whiteSpace="nowrap">MB</Text>
                  </Flex>
                  <Text fontSize="10px" color="#94a3b8" mt={2}>Saved automatically · default 200MB</Text>
                </PopoverBody>
              </PopoverContent>
            </Popover>
            <InputGroup w="300px" size="sm" ml={2}>
              <InputLeftElement h="30px" w="28px" pointerEvents="none" color="#94a3b8" fontSize="14px">⌕</InputLeftElement>
              <Input
                ref={findInputRef}
                value={searchTerm}
                onChange={e => setSearchTerm(e.target.value)}
                onKeyDown={e => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (searchTerm !== debouncedSearchTerm) setDebouncedSearchTerm(searchTerm)   // search now
                    else if (matchCount > 0) goToMatch(e.shiftKey ? -1 : 1)
                  }
                  else if (e.key === 'Escape') { e.preventDefault(); setSearchTerm(''); e.currentTarget.blur() }
                }}
                placeholder="Find in response — type, then Enter"
                h="30px" pl="28px" pr={searchTerm ? '96px' : '10px'} fontSize="12.5px" fontFamily={C.mono}
                borderWidth="1px" borderColor={debouncedSearchTerm && matchCount === 0 ? 'rgba(220,38,38,0.55)' : '#D8DAE8'}
                borderRadius="6px" bg="#fff" color="#1a1a2e"
                _focus={{ borderColor: C.pu, boxShadow: '0 0 0 3px rgba(124,106,247,0.15)' }}
                aria-label="Find in response"
              />
              {searchTerm && (
                <InputRightElement h="30px" w="auto" pr={1} gap={1}>
                  {searchTerm !== debouncedSearchTerm ? (
                    <Text fontSize="10.5px" color="#94a3b8" whiteSpace="nowrap" borderWidth="1px" borderColor="#E4E5F0" borderRadius="4px" px={1.5} title="Press Enter to search">↵ Enter</Text>
                  ) : debouncedSearchTerm && (
                    <Text fontSize="11px" color={matchCount > 0 ? '#64748b' : C.red} whiteSpace="nowrap" aria-live="polite">
                      {matchCount > 0 ? `${currentMatchIndex + 1} of ${matchCount.toLocaleString()}${matchCountIsCapped ? '+' : ''}` : 'No results'}
                    </Text>
                  )}
                  <IconButton aria-label="Clear search" title="Clear (Esc)" icon={<span>✕</span>} onClick={() => setSearchTerm('')}
                    size="xs" variant="ghost" color="#94a3b8" minW="22px" h="22px" />
                </InputRightElement>
              )}
            </InputGroup>
            {debouncedSearchTerm && (
              <>
                {/* The leaves-cap case is the more concerning one to leave
                    silent: unlike matchCountIsCapped (which already shows
                    a "+"), a rare/absent term hitting the leaf ceiling can
                    show a LOW or ZERO count with no visual signal that
                    the search didn't actually cover the whole response. */}
                {matchCountCappedByLeaves && (
                  <Text
                    fontSize="11px" color={C.amber} fontWeight={600}
                    title={`Checked ${treeMatchInfo.leavesChecked.toLocaleString()} of ${totalLeafCount.toLocaleString()} values in this response so far -- click "Search further" to keep going.`}
                  >
                    ⚠ {totalLeafCount > 0 ? `${Math.min(100, Math.round((treeMatchInfo.leavesChecked / totalLeafCount) * 100))}% checked` : 'may be incomplete'}
                  </Text>
                )}
                {matchCount > 0 && (
                  <>
                    <IconButton aria-label="Previous match" title="Previous match (Shift+Enter)" icon={<span>↑</span>} onClick={() => goToMatch(-1)}
                      size="sm" minW="28px" h="28px" variant="ghost" color="#475569" fontWeight={700} _hover={{ bg: '#EEF0F6' }} />
                    <IconButton aria-label="Next match" title="Next match (Enter)" icon={<span>↓</span>} onClick={() => goToMatch(1)}
                      size="sm" minW="28px" h="28px" variant="ghost" color="#475569" fontWeight={700} _hover={{ bg: '#EEF0F6' }} />
                  </>
                )}
                {/* Only meaningful in tree mode -- raw/paginated text
                    search is already bounded by page size (~3MB), not by
                    these two tree-specific caps, so there's nothing to
                    search further into there. This is now purely
                    informational: the effect above increments
                    capMultiplier automatically on its own, no click
                    needed -- this just shows that it's still working,
                    with a live percentage rather than a static label. */}
                {isTreeMode && isSearchingFurther && (
                  <Flex align="center" gap={1.5} fontSize="11px" fontWeight={600} color={C.amber}>
                    <Spinner size="xs" thickness="2px" speed="0.7s" />
                    Searching… {totalLeafCount > 0 ? `${Math.min(100, Math.round((treeMatchInfo.leavesChecked / totalLeafCount) * 100))}%` : ''}
                  </Flex>
                )}
              </>
            )}
            {pageCount > 1 && !(view === 'pretty' && parsedJson !== null) && (
              <Flex align="center" gap={1} ml={2}>
                <IconButton aria-label="Previous page" icon={<span>‹</span>} isDisabled={page === 0} onClick={() => setPage(p => Math.max(0, p - 1))}
                  size="xs" w="20px" h="20px" borderWidth="1px" borderColor={C.border} bg="#fff" color="#64748b" />
                <Text fontSize="11px" color="#64748b" fontWeight={600} whiteSpace="nowrap">Page {page + 1}/{pageCount}</Text>
                <IconButton aria-label="Next page" icon={<span>›</span>} isDisabled={page === pageCount - 1} onClick={() => setPage(p => Math.min(pageCount - 1, p + 1))}
                  size="xs" w="20px" h="20px" borderWidth="1px" borderColor={C.border} bg="#fff" color="#64748b" />
              </Flex>
            )}
            <CopyButton text={pageText} />
          </Flex>
          {view === 'play' && hasMedia ? (
            // its own safety net: a player failure stays inside this panel
            <ErrorBoundary name="Media player" resetKey={response} fallback={({ error, reset }) => (
              <Flex flex={1} direction="column" align="center" justify="center" gap={2} p={6} bg="#f8f8fc">
                <Text fontSize="13px" fontWeight={700} color={C.red}>The player hit an error</Text>
                <Text fontSize="11px" fontFamily={C.mono} color="#64748b" maxW="560px" textAlign="center" wordBreak="break-word">{String(error?.message || error)}</Text>
                <Flex gap={2}>
                  <Button size="xs" onClick={reset} bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }}>Try again</Button>
                  <Button size="xs" variant="outline" onClick={() => setView('text')}>Show as text</Button>
                </Flex>
              </Flex>
            )}>
              <MediaPanel media={media} response={response} />
            </ErrorBoundary>
          ) : view === 'preview' ? (
            <Box as="iframe" srcDoc={response.body} flex={1} border="none" bg="#fff" />
          ) : view === 'pretty' && parsedJson !== null ? (
            <Box
              flex={1} overflowY="auto" p={4} bg="#f8f8fc"
              sx={{
                // A wider, higher-contrast scrollbar specifically for
                // this large-content area -- the app's normal global
                // scrollbar (theme.js) is deliberately thin/subtle for
                // everyday UI, but that becomes a real usability problem
                // once a response is hundreds or thousands of lines
                // long: nothing to actually grab onto, no visible sense
                // of how far through the content the current scroll
                // position is. Overridden with a specific selector here
                // so this stays scoped to just these two long-content
                // views, not the whole app.
                '&::-webkit-scrollbar': { width: '14px' },
                '&::-webkit-scrollbar-track': { background: C.panel },
                '&::-webkit-scrollbar-thumb': {
                  background: C.pu, borderRadius: '7px',
                  border: `3px solid ${C.panel}`,   // shrinks the visible thumb slightly for a cleaner look, same technique browsers use natively
                },
                '&::-webkit-scrollbar-thumb:hover': { background: C.pu2 },
              }}
            >
              <JsonTreeView data={parsedJson} searchTerm={debouncedSearchTerm} currentMatchIndex={currentMatchIndex} matchSet={treeMatchInfo.matchSet} expandAllSignal={expandAllSignal} />
            </Box>
          ) : (
            <Box
              as="pre" flex={1} m={0} p={4} overflowY="auto" fontSize="12px" fontWeight={600} fontFamily={C.mono}
              color="#1a1a2e" lineHeight={1.6} whiteSpace="pre-wrap" bg="#f8f8fc"
              sx={{
                '&::-webkit-scrollbar': { width: '14px' },
                '&::-webkit-scrollbar-track': { background: C.panel },
                '&::-webkit-scrollbar-thumb': {
                  background: C.pu, borderRadius: '7px',
                  border: `3px solid ${C.panel}`,
                },
                '&::-webkit-scrollbar-thumb:hover': { background: C.pu2 },
              }}
            >
              <Box as="style">{'@keyframes apm-match-pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(234,88,12,0.6) } 50% { box-shadow: 0 0 0 8px rgba(234,88,12,0) } }'}</Box>
              <Box as="span" dangerouslySetInnerHTML={{ __html: coloredHtmlCached(pageText, debouncedSearchTerm, currentMatchIndex) }} />
            </Box>
          )}
        </Flex>
      )}

      {/* Headers */}
      {tab === 'headers' && (
        <Box flex={1} overflowY="auto" p={4}>
          {hdrs.map(([k, v]) => (
            <Flex key={k} gap={3} py={1.5} borderBottom={`1px solid ${C.border}`}>
              <Text flex={1} fontSize="12px" color={C.pu} fontFamily={C.mono} fontWeight={600}>{k}</Text>
              <Text flex={2} fontSize="12px" fontWeight={600} color="#475569" fontFamily={C.mono} wordBreak="break-all">{v}</Text>
            </Flex>
          ))}
        </Box>
      )}

      {/* Cookies */}
      {tab === 'cookies' && (
        <Box flex={1} p={4} fontSize="12px" color="#94a3b8">
          {(response.cookies || []).length === 0 ? 'No cookies' : (response.cookies || []).map((c, i) => (
            <Box key={i} py={1.5} borderBottom={`1px solid ${C.border}`} fontFamily={C.mono} fontWeight={600} color="#475569">{c}</Box>
          ))}
        </Box>
      )}

      {/* Code */}
      {tab === 'code' && <CodeGen req={response._req} />}
    </Flex>
  )
}

// ▶ play view: the stream itself, or a list of the media links found in the
// response with the selected one playing above it.
function MediaPanel({ media, response }) {
  const reqUrl = response._req?.url
  const items = media.self ? [{ url: reqUrl, kind: media.self, path: '' }] : media.links
  const [sel, setSel] = useState(0)
  const [filter, setFilter] = useState('')
  useEffect(() => { setSel(0) }, [response])
  const cur = items[Math.min(sel, items.length - 1)]
  const shown = filter ? items.map((it, i) => [it, i]).filter(([it]) => (it.url + ' ' + it.path).toLowerCase().includes(filter.toLowerCase())) : items.map((it, i) => [it, i])
  return (
    <Flex flex={1} direction="column" overflow="auto" p={4} bg="#f8f8fc" gap={3}>
      {cur?.url ? (
        <Suspense fallback={<Text fontSize="12px" color="#94a3b8">Loading player…</Text>}>
          <PlayerHost key={cur.url} url={cur.url} kind={cur.kind} requestHeaders={response._req?.headers} manifestText={media.self && cur.url === reqUrl ? response.body : undefined}
            licenceHints={media.licences || []} streamPath={cur.path || ''} />
        </Suspense>
      ) : <Text fontSize="12px" color="#94a3b8">No playable URL.</Text>}
      {cur && (
        <Text fontSize="11px" fontFamily={C.mono} color="#64748b" wordBreak="break-all">
          <b>{KIND_LABEL[cur.kind]}</b>{cur.path ? ` · ${cur.path}` : ''} · {cur.url}
        </Text>
      )}
      {!media.self && items.length > 1 && (
        <Box bg="#fff" border={`1px solid ${C.border}`} borderRadius="8px" overflow="hidden">
          <Flex align="center" gap={2} px={3} py={2} borderBottom={`1px solid ${C.border}`}>
            <Text fontSize="11px" fontWeight={700} color="#475569">{items.length} media link{items.length === 1 ? '' : 's'} in this response</Text>
            <Input size="xs" h="24px" ml="auto" w="220px" value={filter} onChange={e => setFilter(e.target.value)} placeholder="Filter links…" fontSize="11px" />
          </Flex>
          <Box maxH="260px" overflowY="auto">
            {shown.map(([it, i]) => (
              <Flex key={it.url} align="center" gap={2} px={3} py={1.5} cursor="pointer" onClick={() => setSel(i)}
                bg={i === sel ? 'rgba(124,106,247,0.08)' : 'transparent'} _hover={{ bg: i === sel ? 'rgba(124,106,247,0.1)' : '#f8f8fc' }}
                borderLeft={i === sel ? `2.5px solid ${C.pu}` : '2.5px solid transparent'}>
                <Text as="span" fontSize="9.5px" fontWeight={700} color={C.pu} bg="rgba(124,106,247,0.08)" borderRadius="3px" px={1.5} flexShrink={0}>{KIND_LABEL[it.kind]}</Text>
                {it.path && <Text fontSize="10.5px" fontFamily={C.mono} color="#94a3b8" flexShrink={0} maxW="35%" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap" title={it.path}>{it.path}</Text>}
                <Text fontSize="11px" fontFamily={C.mono} color="#1a1a2e" flex={1} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap" title={it.url}>{it.url}</Text>
                <Text fontSize="11px" color={i === sel ? C.pu : '#94a3b8'} fontWeight={600} flexShrink={0}>{i === sel ? '▶ playing' : '▶ play'}</Text>
              </Flex>
            ))}
          </Box>
        </Box>
      )}
    </Flex>
  )
}
