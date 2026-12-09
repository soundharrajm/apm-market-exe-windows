import { useState, useEffect, useRef, Fragment } from 'react'
import { Box, Flex, Text, Textarea, Button, useToast } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import JsonTreeView from './JsonTreeView.jsx'

// Recursively diffs two parsed JSON values, returning a flat list of
// {path, type: 'added'|'removed'|'changed', oldValue?, newValue?}.
// Arrays are compared index-by-index (not by content-matching/reordering
// detection -- a reordered array shows as N "changed" entries rather
// than being recognized as a reorder), which is simpler and correct for
// the common case of comparing two API responses where element order is
// typically stable between calls.
function diffJson(a, b, path = '') {
  const diffs = []
  if (a === b) return diffs

  const aIsObj = a !== null && typeof a === 'object'
  const bIsObj = b !== null && typeof b === 'object'
  if (!aIsObj || !bIsObj || Array.isArray(a) !== Array.isArray(b)) {
    if (JSON.stringify(a) === JSON.stringify(b)) return diffs
    diffs.push({ path: path || '(root)', type: 'changed', oldValue: a, newValue: b })
    return diffs
  }

  if (Array.isArray(a)) {
    const maxLen = Math.max(a.length, b.length)
    for (let i = 0; i < maxLen; i++) {
      const childPath = `${path}[${i}]`
      if (i >= a.length) diffs.push({ path: childPath, type: 'added', newValue: b[i] })
      else if (i >= b.length) diffs.push({ path: childPath, type: 'removed', oldValue: a[i] })
      else diffs.push(...diffJson(a[i], b[i], childPath))
    }
    return diffs
  }

  const keys = new Set([...Object.keys(a), ...Object.keys(b)])
  for (const key of keys) {
    const childPath = path ? `${path}.${key}` : key
    if (!(key in a)) diffs.push({ path: childPath, type: 'added', newValue: b[key] })
    else if (!(key in b)) diffs.push({ path: childPath, type: 'removed', oldValue: a[key] })
    else diffs.push(...diffJson(a[key], b[key], childPath))
  }
  return diffs
}

const fmt = (v) => (v === undefined ? '—' : JSON.stringify(v))

// LCS-based line diff -- the same algorithm family git diff/Meld use.
// Aligns two texts line by line: 'equal' lines appear on both sides
// unchanged, 'delete'/'insert' are lines only present on one side.
// O(n*m) in both time and space (a DP table sized linesA.length x
// linesB.length) -- fine for normal API responses, genuinely risky for
// two multi-thousand-line documents in one shot. Instead of refusing
// outright past MAX_DIFF_LINES, that constant is used as a per-step
// WINDOW SIZE instead: the first pass diffs just the first 3000 lines of
// each side, then automatically expands (3000 -> 6000 -> 9000...) in the
// background until the window covers the entire document -- same
// auto-expanding-cap approach already proven for the tree search feature.
const MAX_DIFF_LINES = 3000
function computeLineDiff(linesA, linesB) {
  const n = linesA.length, m = linesB.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i][j] = linesA[i] === linesB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const ops = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (linesA[i] === linesB[j]) { ops.push({ type: 'equal', a: linesA[i], b: linesB[j] }); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { ops.push({ type: 'delete', a: linesA[i] }); i++ }
    else { ops.push({ type: 'insert', b: linesB[j] }); j++ }
  }
  while (i < n) { ops.push({ type: 'delete', a: linesA[i] }); i++ }
  while (j < m) { ops.push({ type: 'insert', b: linesB[j] }); j++ }
  return ops
}

// Pairs up adjacent delete-runs and insert-runs into "changed" rows --
// shows old vs new on the SAME row (matching a typical side-by-side diff
// tool's convention) rather than as separate delete-then-insert rows.
function buildDiffRows(ops) {
  const rows = []
  let k = 0
  while (k < ops.length) {
    if (ops[k].type === 'equal') { rows.push({ type: 'equal', left: ops[k].a, right: ops[k].b }); k++; continue }
    const deletes = []
    while (k < ops.length && ops[k].type === 'delete') { deletes.push(ops[k].a); k++ }
    const inserts = []
    while (k < ops.length && ops[k].type === 'insert') { inserts.push(ops[k].b); k++ }
    const pairCount = Math.min(deletes.length, inserts.length)
    for (let p = 0; p < pairCount; p++) rows.push({ type: 'changed', left: deletes[p], right: inserts[p] })
    for (let p = pairCount; p < deletes.length; p++) rows.push({ type: 'removed', left: deletes[p], right: null })
    for (let p = pairCount; p < inserts.length; p++) rows.push({ type: 'added', left: null, right: inserts[p] })
  }
  return rows
}

// Word-level diff WITHIN one changed line pair -- splits on word
// boundaries (keeping delimiters/whitespace as their own tokens) so e.g.
// "Movie 2" vs "Movie 3" only highlights the "2"/"3" token, not the
// entire line. Small enough per-call (one line's worth of tokens) that
// no cap is needed here the way the full-document line diff needs one.
function tokenize(line) {
  return line.match(/\w+|\W+/g) || []
}
function diffTokens(tokensA, tokensB) {
  const n = tokensA.length, m = tokensB.length
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0))
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    dp[i][j] = tokensA[i] === tokensB[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  }
  const segA = [], segB = []
  let i = 0, j = 0
  while (i < n && j < m) {
    if (tokensA[i] === tokensB[j]) { segA.push({ t: tokensA[i], same: true }); segB.push({ t: tokensB[j], same: true }); i++; j++ }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { segA.push({ t: tokensA[i], same: false }); i++ }
    else { segB.push({ t: tokensB[j], same: false }); j++ }
  }
  while (i < n) { segA.push({ t: tokensA[i], same: false }); i++ }
  while (j < m) { segB.push({ t: tokensB[j], same: false }); j++ }
  return { segA, segB }
}

// Used only for the tree-view toggle -- returns null on invalid JSON
// rather than throwing, so switching to tree mode while the text is
// mid-edit (or genuinely broken) shows a clear inline message instead of
// crashing the page.
function tryParse(text) {
  try { return { value: JSON.parse(text), error: null } }
  catch (e) { return { value: null, error: e.message } }
}

const TYPE_STYLE = {
  added:   { color: C.green, bg: 'rgba(22,163,74,0.08)', label: '+ added' },
  removed: { color: C.red,   bg: 'rgba(220,38,38,0.08)', label: '− removed' },
  changed: { color: C.amber, bg: 'rgba(217,119,6,0.08)', label: '~ changed' },
}

const PLACEHOLDER_A = `{
  "id": 1,
  "name": "Alice",
  "tags": ["a", "b"]
}`
const PLACEHOLDER_B = `{
  "id": 1,
  "name": "Alicia",
  "tags": ["a", "b", "c"]
}`

export default function JsonComparatorPage() {
  const toast = useToast()
  const [textA, setTextA] = useState(PLACEHOLDER_A)
  const [textB, setTextB] = useState(PLACEHOLDER_B)
  const [result, setResult] = useState(null) // null | { diffs: [] } | { parseError: string }
  // Per-side view toggle -- 'text' shows the editable Textarea (as
  // before), 'tree' shows the SAME JsonTreeView component already used
  // and battle-tested in ResponseViewer.jsx (all its safety caps --
  // 500-item-per-level limit, depth-based auto-collapse -- apply here
  // too, for free, rather than building a second tree renderer). Tree
  // mode is read-only, matching how it's used elsewhere in this app.
  const [viewModeA, setViewModeA] = useState('text')
  const [viewModeB, setViewModeB] = useState('text')
  // Reuses the exact same expandAll mechanism already built and proven
  // in JsonTreeView.jsx/ResponseViewer.jsx -- independent per side, so
  // expanding A's tree doesn't affect B's.
  // One-time trigger signals (see JsonTreeView.jsx) instead of a
  // persistent boolean -- previously, Expand All staying "on" silently
  // blocked individual per-node clicks from having any visible effect.
  const [expandSignalA, setExpandSignalA] = useState({ action: null, version: 0 })
  const [lastActionA, setLastActionA] = useState(null)
  const [expandSignalB, setExpandSignalB] = useState({ action: null, version: 0 })
  const [lastActionB, setLastActionB] = useState(null)
  // Scroll refs for the two boxes -- when BOTH sides are showing the
  // embedded diff view, scrolling one needs to move the other in lockstep
  // so the aligned rows stay visually lined up (this is what keeps them
  // synchronized now that the diff renders INSIDE two separately
  // scrolling boxes, rather than as one shared container the way the
  // full-width version below the boxes used to guarantee it structurally).
  const scrollRefA = useRef(null)
  const scrollRefB = useRef(null)
  const syncScroll = (target) => (e) => {
    if (target.current && target.current.scrollTop !== e.target.scrollTop) target.current.scrollTop = e.target.scrollTop
  }
  // Which style the RESULT is shown in -- 'list' is the original flat
  // path/value diff list, 'aligned' is the new side-by-side line diff
  // (like git diff/Meld) with word-level highlighting inside changed lines.
  const [showListDetail, setShowListDetail] = useState(false)

  // Snapshot of the two pretty-printed line arrays as of the last
  // Compare click -- kept separate from the live-editable textA/textB so
  // the auto-expanding effect below reacts to a STABLE pair, not to
  // every keystroke. null until Compare is actually clicked.
  const [comparedLines, setComparedLines] = useState(null) // { linesA, linesB } | null
  // Same auto-expanding-cap pattern already proven for the tree search:
  // starts at 1 (window = MAX_DIFF_LINES), automatically increments in
  // the background (never a manual "keep going" click) until the window
  // covers the entire document, at which point the FULL, exact diff is
  // shown and a single notification announces completion.
  const [diffCapMultiplier, setDiffCapMultiplier] = useState(1)
  const [isDiffingFurther, setIsDiffingFurther] = useState(false)

  // Shared by both Beautify buttons -- parses whatever's currently typed
  // into that specific textarea and re-stringifies with 2-space
  // indentation, replacing its content. Shows a toast rather than
  // silently doing nothing if the current text isn't valid JSON at all
  // (e.g. mid-edit, or genuinely malformed) -- an unhelpful/silent no-op
  // there would just look broken.
  const beautify = (text, setText, label, setViewMode) => {
    try {
      const parsed = JSON.parse(text)
      setText(JSON.stringify(parsed, null, 2))
      // Switch back to text view so the reformatted result is actually
      // visible -- beautifying while viewing the tree would otherwise
      // silently update the underlying text with nothing appearing to
      // change on screen, since the tree renderer looks the same
      // regardless of the source text's original formatting.
      setViewMode('text')
    } catch (e) {
      toast({
        title: `Can't beautify ${label}`,
        description: e.message,
        status: 'error', duration: 4000, isClosable: true, position: 'bottom-right',
      })
    }
  }

  // The opposite of beautify -- JSON.stringify with no indent argument
  // produces a fully compact, single-line result with every bit of
  // whitespace/newlines removed entirely.
  const minify = (text, setText, label, setViewMode) => {
    try {
      const parsed = JSON.parse(text)
      setText(JSON.stringify(parsed))
      setViewMode('text')
    } catch (e) {
      toast({
        title: `Can't minify ${label}`,
        description: e.message,
        status: 'error', duration: 4000, isClosable: true, position: 'bottom-right',
      })
    }
  }

  const runCompare = () => {
    let a, b
    try {
      a = JSON.parse(textA)
    } catch (e) {
      setResult({ parseError: `JSON A is not valid: ${e.message}` })
      return
    }
    try {
      b = JSON.parse(textB)
    } catch (e) {
      setResult({ parseError: `JSON B is not valid: ${e.message}` })
      return
    }
    const diffs = diffJson(a, b)

    // Pretty-print both sides with consistent 2-space indentation before
    // line-diffing -- comparing minified vs pretty (or differently
    // indented) JSON line-by-line wouldn't align meaningfully at all.
    const linesA = JSON.stringify(a, null, 2).split('\n')
    const linesB = JSON.stringify(b, null, 2).split('\n')

    setResult({ diffs, alignedRows: null, alignedComplete: false })
    if (diffs.length > 0) {
      setViewModeA('diff')
      setViewModeB('diff')
    }
    // Resetting to 1 (even if it's already 1 from a prior compare)
    // still needs to trigger the effect below -- comparedLines itself
    // changing is what does that, since it's a genuinely new snapshot
    // object each time regardless of multiplier value.
    setDiffCapMultiplier(1)
    setComparedLines({ linesA, linesB })
  }

  // Computes the windowed aligned diff, auto-expanding the window in the
  // background exactly like the tree search's "keep searching" loop --
  // no manual button, just a live percentage while it runs and one
  // notification once the ENTIRE document has actually been covered.
  // Each step recomputes from scratch with a larger window (same
  // approach already used for the search caps) rather than attempting to
  // resume mid-computation, which keeps this consistent with the rest of
  // the app rather than introducing a second, different strategy.
  const hasAnnouncedDiffRef = useRef(false)
  useEffect(() => {
    if (!comparedLines) return
    const { linesA, linesB } = comparedLines
    const totalLines = Math.max(linesA.length, linesB.length)
    const windowSize = MAX_DIFF_LINES * diffCapMultiplier
    const fullyCovered = windowSize >= totalLines

    const windowedA = fullyCovered ? linesA : linesA.slice(0, windowSize)
    const windowedB = fullyCovered ? linesB : linesB.slice(0, windowSize)
    const alignedRows = buildDiffRows(computeLineDiff(windowedA, windowedB))

    setResult(prev => prev && ({ ...prev, alignedRows, alignedComplete: fullyCovered }))

    if (!fullyCovered) {
      setIsDiffingFurther(true)
      hasAnnouncedDiffRef.current = false
      const t = setTimeout(() => setDiffCapMultiplier(m => m + 1), 120)
      return () => clearTimeout(t)
    }

    setIsDiffingFurther(false)
    hasAnnouncedDiffRef.current = true
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [comparedLines, diffCapMultiplier])

  return (
    <Flex direction="column" flex={1} overflow="hidden">
      <Flex align="center" justify="space-between" px={4} py={2.5} borderBottom={`1px solid ${C.border}`} flexShrink={0} gap={3}>
        <Text fontSize="14px" fontWeight={700} color={C.text}>JSON Comparator</Text>
        <Text fontSize="11px" color="#94a3b8" display={{ base: 'none', lg: 'block' }} textAlign="right">
          Compares two JSON documents field by field. Arrays are compared by index, not by content-matching --
          a reordered array shows as changed entries, not a detected reorder.
        </Text>
      </Flex>

      <Flex flex={1} overflow="hidden" direction={{ base: 'column', md: 'row' }} minH={0}>
        <Flex direction="column" flex={1} minW={0} minH={0} borderRight={{ base: 'none', md: `1px solid ${C.border}` }} borderBottom={{ base: `1px solid ${C.border}`, md: 'none' }} p={3} gap={2}>
          <Flex align="center" justify="space-between" wrap="wrap" gap={1.5}>
            <Text fontSize="12px" fontWeight={700} color="#64748b">JSON A (original)</Text>
            <Flex gap={1.5} wrap="wrap">
              {['text', 'tree', 'diff'].map(m => (
                <Button key={m} onClick={() => setViewModeA(m)} size="xs" fontWeight="normal"
                  isDisabled={m === 'diff' && !(result?.diffs?.length > 0)}
                  borderWidth={viewModeA === m ? '1.5px' : '1px'} borderColor={viewModeA === m ? C.pu : C.border}
                  bg={viewModeA === m ? 'rgba(124,106,247,0.06)' : '#fff'} color={viewModeA === m ? C.pu : '#64748b'}>
                  {m}
                </Button>
              ))}
              <Button onClick={() => beautify(textA, setTextA, 'JSON A', setViewModeA)} size="xs" fontWeight={600} variant="outline" borderColor={C.border} color={C.pu}>
                ✨ Beautify
              </Button>
              <Button onClick={() => minify(textA, setTextA, 'JSON A', setViewModeA)} size="xs" fontWeight={600} variant="outline" borderColor={C.border} color={C.pu}>
                📦 Minify
              </Button>
              {viewModeA === 'tree' && (
                <Button onClick={() => {
                  const next = lastActionA === 'expand' ? 'collapse' : 'expand'
                  setLastActionA(next)
                  setExpandSignalA(prev => ({ action: next, version: prev.version + 1 }))
                }} size="xs" fontWeight="normal"
                  borderWidth="1px" borderColor={lastActionA === 'expand' ? C.pu : C.border}
                  bg={lastActionA === 'expand' ? 'rgba(124,106,247,0.06)' : '#fff'} color={lastActionA === 'expand' ? C.pu : '#64748b'}>
                  {lastActionA === 'expand' ? '▾ Collapse All' : '▸ Expand All'}
                </Button>
              )}
            </Flex>
          </Flex>
          {viewModeA === 'text' ? (
            <Textarea
              value={textA} onChange={e => setTextA(e.target.value)}
              flex={1} fontFamily={C.mono} fontSize="12px" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border}
              resize="none" spellCheck={false}
              sx={{ whiteSpace: 'pre-wrap !important', wordBreak: 'break-word !important', overflowWrap: 'break-word !important', overflowX: 'hidden !important' }}
            />
          ) : viewModeA === 'tree' ? (
            <Box flex={1} overflowY="auto" p={3} bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border} borderRadius="6px">
              {(() => {
                const { value, error } = tryParse(textA)
                if (error) return <Text fontSize="12px" color={C.red}>Not valid JSON: {error}</Text>
                return <JsonTreeView data={value} searchTerm="" currentMatchIndex={-1} expandAllSignal={expandSignalA} />
              })()}
            </Box>
          ) : (
            <SideDiffView
              alignedRows={result?.alignedRows} side="left" scrollRef={scrollRefA}
              onScroll={viewModeB === 'diff' ? syncScroll(scrollRefB) : undefined}
            />
          )}
        </Flex>
        <Flex direction="column" flex={1} minW={0} minH={0} p={3} gap={2}>
          <Flex align="center" justify="space-between" wrap="wrap" gap={1.5}>
            <Text fontSize="12px" fontWeight={700} color="#64748b">JSON B (compare against)</Text>
            <Flex gap={1.5} wrap="wrap">
              {['text', 'tree', 'diff'].map(m => (
                <Button key={m} onClick={() => setViewModeB(m)} size="xs" fontWeight="normal"
                  isDisabled={m === 'diff' && !(result?.diffs?.length > 0)}
                  borderWidth={viewModeB === m ? '1.5px' : '1px'} borderColor={viewModeB === m ? C.pu : C.border}
                  bg={viewModeB === m ? 'rgba(124,106,247,0.06)' : '#fff'} color={viewModeB === m ? C.pu : '#64748b'}>
                  {m}
                </Button>
              ))}
              <Button onClick={() => beautify(textB, setTextB, 'JSON B', setViewModeB)} size="xs" fontWeight={600} variant="outline" borderColor={C.border} color={C.pu}>
                ✨ Beautify
              </Button>
              <Button onClick={() => minify(textB, setTextB, 'JSON B', setViewModeB)} size="xs" fontWeight={600} variant="outline" borderColor={C.border} color={C.pu}>
                📦 Minify
              </Button>
              {viewModeB === 'tree' && (
                <Button onClick={() => {
                  const next = lastActionB === 'expand' ? 'collapse' : 'expand'
                  setLastActionB(next)
                  setExpandSignalB(prev => ({ action: next, version: prev.version + 1 }))
                }} size="xs" fontWeight="normal"
                  borderWidth="1px" borderColor={lastActionB === 'expand' ? C.pu : C.border}
                  bg={lastActionB === 'expand' ? 'rgba(124,106,247,0.06)' : '#fff'} color={lastActionB === 'expand' ? C.pu : '#64748b'}>
                  {lastActionB === 'expand' ? '▾ Collapse All' : '▸ Expand All'}
                </Button>
              )}
            </Flex>
          </Flex>
          {viewModeB === 'text' ? (
            <Textarea
              value={textB} onChange={e => setTextB(e.target.value)}
              flex={1} fontFamily={C.mono} fontSize="12px" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border}
              resize="none" spellCheck={false}
              sx={{ whiteSpace: 'pre-wrap !important', wordBreak: 'break-word !important', overflowWrap: 'break-word !important', overflowX: 'hidden !important' }}
            />
          ) : viewModeB === 'tree' ? (
            <Box flex={1} overflowY="auto" p={3} bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border} borderRadius="6px">
              {(() => {
                const { value, error } = tryParse(textB)
                if (error) return <Text fontSize="12px" color={C.red}>Not valid JSON: {error}</Text>
                return <JsonTreeView data={value} searchTerm="" currentMatchIndex={-1} expandAllSignal={expandSignalB} />
              })()}
            </Box>
          ) : (
            <SideDiffView
              alignedRows={result?.alignedRows} side="right" scrollRef={scrollRefB}
              onScroll={viewModeA === 'diff' ? syncScroll(scrollRefA) : undefined}
            />
          )}
        </Flex>
      </Flex>

      <Flex align="center" gap={3} px={4} py={2.5} borderTop={`1px solid ${C.border}`} flexShrink={0}>
        <Button onClick={runCompare} bg={C.pu} color="#fff" fontWeight={700} size="sm" _hover={{ bg: C.pu2 }}>
          Compare
        </Button>
        {result?.parseError && (
          <Text fontSize="12px" color={C.red} fontWeight={600}>{result.parseError}</Text>
        )}
        {result && !result.parseError && (
          <Text fontSize="12px" fontWeight={700} color={result.diffs.length === 0 ? C.green : C.text}>
            {result.diffs.length === 0 ? '✓ Identical -- no differences found' : `${result.diffs.length} difference${result.diffs.length === 1 ? '' : 's'} found`}
          </Text>
        )}
        {isDiffingFurther && comparedLines && (
          <Flex align="center" gap={1.5} fontSize="11px" fontWeight={600} color={C.amber}>
            <Box as="span" w="8px" h="8px" borderRadius="50%" bg={C.amber} sx={{ animation: 'apm-pulse 1s ease-in-out infinite' }} />
            Checking… {Math.min(100, Math.round((MAX_DIFF_LINES * diffCapMultiplier / Math.max(comparedLines.linesA.length, comparedLines.linesB.length)) * 100))}%
            <Box as="style">{'@keyframes apm-pulse { 0%,100% { opacity: 1 } 50% { opacity: 0.3 } }'}</Box>
          </Flex>
        )}
        {result && !result.parseError && result.diffs.length > 0 && (
          <Button onClick={() => setShowListDetail(v => !v)} size="xs" fontWeight="normal" ml="auto"
            borderWidth="1px" borderColor={showListDetail ? C.pu : C.border}
            bg={showListDetail ? 'rgba(124,106,247,0.06)' : '#fff'} color={showListDetail ? C.pu : '#64748b'}>
            {showListDetail ? 'Hide' : 'Show'} path list
          </Button>
        )}
      </Flex>

      {(viewModeA === 'diff' || viewModeB === 'diff') && result?.diffs?.length > 0 && <DiffLegend />}

      {result && !result.parseError && result.diffs.length > 0 && showListDetail && (
        <Box flex="0 0 auto" maxH="280px" overflowY="auto" borderTop={`1px solid ${C.border}`} px={4} py={2}>
          {result.diffs.map((d, i) => {
            const style = TYPE_STYLE[d.type]
            return (
              <Flex key={i} align="baseline" gap={2} py={1} fontSize="12px">
                <Text as="span" fontSize="10px" fontWeight={700} color={style.color} bg={style.bg} borderRadius="4px" px={1.5} flexShrink={0}>
                  {style.label}
                </Text>
                <Text fontFamily={C.mono} color={C.pu} fontWeight={700} flexShrink={0}>{d.path}</Text>
                {d.type === 'changed' && (
                  <Text fontFamily={C.mono} color="#475569">
                    <Text as="span" color={C.red} textDecoration="line-through">{fmt(d.oldValue)}</Text>
                    {' → '}
                    <Text as="span" color={C.green}>{fmt(d.newValue)}</Text>
                  </Text>
                )}
                {d.type === 'added' && <Text fontFamily={C.mono} color={C.green}>{fmt(d.newValue)}</Text>}
                {d.type === 'removed' && <Text fontFamily={C.mono} color={C.red}>{fmt(d.oldValue)}</Text>}
              </Flex>
            )
          })}
        </Box>
      )}
    </Flex>
  )
}

// Renders the side-by-side aligned diff -- each row is ONE Flex with both
// sides as children, which is what keeps left/right visually aligned
// without needing synchronized-scroll JS between two separate scrolling
// panels (a single shared scroll container guarantees it structurally).
const ROW_STYLE = {
  equal:   { leftBg: 'transparent', rightBg: 'transparent' },
  changed: { leftBg: 'rgba(220,38,38,0.06)', rightBg: 'rgba(22,163,74,0.06)' },
  removed: { leftBg: 'rgba(220,38,38,0.1)', rightBg: '#f1f1f4' },
  added:   { leftBg: '#f1f1f4', rightBg: 'rgba(22,163,74,0.1)' },
}
const MAX_VISIBLE_DIFF_ROWS = 1000

function TokenLine({ text, otherText, side }) {
  // Word-level highlighting only makes sense when there's actually a
  // counterpart line on the other side to diff against (a 'changed'
  // row) -- 'removed'/'added' rows just show the plain line, since
  // there's nothing on the other side to compare it to.
  if (otherText == null) return <>{text}</>
  const { segA, segB } = diffTokens(tokenize(text), tokenize(otherText))
  const segs = side === 'left' ? segA : segB
  return (
    <>
      {segs.map((s, i) => s.same
        ? <Fragment key={i}>{s.t}</Fragment>
        : <Box as="span" key={i} bg={side === 'left' ? 'rgba(220,38,38,0.25)' : 'rgba(22,163,74,0.3)'} borderRadius="2px" fontWeight={700}>{s.t}</Box>
      )}
    </>
  )
}

function DiffLegend() {
  const items = [
    { swatch: 'rgba(220,38,38,0.1)', label: 'Only in A (removed)' },
    { swatch: 'rgba(22,163,74,0.1)', label: 'Only in B (added)' },
    { swatchSplit: ['rgba(220,38,38,0.06)', 'rgba(22,163,74,0.06)'], label: 'Value changed (old → new)' },
    { swatch: 'rgba(220,38,38,0.25)', label: 'Exact part that changed (old)', bold: true },
    { swatch: 'rgba(22,163,74,0.3)', label: 'Exact part that changed (new)', bold: true },
    { swatch: '#f1f1f4', label: '(no line here) -- nothing on this side to compare', italic: true },
  ]
  return (
    <Flex wrap="wrap" gap={4} px={4} py={2} borderTop={`1px solid ${C.border}`} bg="#fafafa" fontSize="11px" color="#64748b">
      {items.map((it, i) => (
        <Flex key={i} align="center" gap={1.5}>
          {it.swatchSplit ? (
            <Flex w="18px" h="12px" borderRadius="3px" overflow="hidden" borderWidth="1px" borderColor={C.border}>
              <Box flex={1} bg={it.swatchSplit[0]} />
              <Box flex={1} bg={it.swatchSplit[1]} />
            </Flex>
          ) : (
            <Box w="18px" h="12px" borderRadius="3px" bg={it.swatch} borderWidth="1px" borderColor={C.border} />
          )}
          <Text fontWeight={it.bold ? 700 : 400} fontStyle={it.italic ? 'italic' : 'normal'}>{it.label}</Text>
        </Flex>
      ))}
    </Flex>
  )
}

function SideDiffView({ alignedRows, side, scrollRef, onScroll }) {
  const [showAll, setShowAll] = useState(false)
  if (!alignedRows) {
    return (
      <Box flex={1} display="flex" alignItems="center" justifyContent="center" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border} borderRadius="6px">
        <Text fontSize="12px" color="#94a3b8">Computing diff…</Text>
      </Box>
    )
  }
  const hiddenCount = alignedRows.length - MAX_VISIBLE_DIFF_ROWS
  const visibleRows = (!showAll && hiddenCount > 0) ? alignedRows.slice(0, MAX_VISIBLE_DIFF_ROWS) : alignedRows
  const bgKey = side === 'left' ? 'leftBg' : 'rightBg'
  const otherKey = side === 'left' ? 'right' : 'left'

  return (
    <Box ref={scrollRef} onScroll={onScroll} flex={1} overflowY="auto" borderWidth="1.5px" borderColor={C.border} borderRadius="6px" fontSize="12px" fontFamily={C.mono}>
      {visibleRows.map((r, i) => {
        const style = ROW_STYLE[r.type]
        const text = r[side]
        return (
          <Box key={i} px={3} py={0.5} bg={style[bgKey]} whiteSpace="pre-wrap" wordBreak="break-word" borderBottom="1px solid rgba(0,0,0,0.04)"
            color={text == null ? '#94a3b8' : C.text} fontStyle={text == null ? 'italic' : 'normal'}>
            {text == null ? '(no line here)' : <TokenLine text={text} otherText={r.type === 'changed' ? r[otherKey] : null} side={side} />}
          </Box>
        )
      })}
      {!showAll && hiddenCount > 0 && (
        <Box px={3} py={1.5} cursor="pointer" color={C.pu} fontSize="11px" fontWeight={600} onClick={() => setShowAll(true)}>
          Show {hiddenCount.toLocaleString()} more rows…
        </Box>
      )}
    </Box>
  )
}
