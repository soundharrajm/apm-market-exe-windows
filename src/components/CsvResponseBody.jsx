import { useState, useEffect, useMemo, useRef, Fragment, memo } from 'react'
import { Box, Flex, Text, Input, InputGroup, InputLeftElement, Button, IconButton, useToast } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import JsonTreeView from './JsonTreeView.jsx'
import { countMatches, buildMatchSet, highlightSegments, MAX_HIGHLIGHT_MATCHES } from '../searchUtils.js'

// One CSV-run row's response body: Text (default) / Tree views + find-in-response.
// Search highlights every match, ↑/↓ (or Enter / Shift+Enter) jumps between
// them, and collapsed tree nodes that contain a match open automatically.
// `initialSearch` lets the runner's "search all responses" box carry its
// term into the row you open.

const MATCH_LEAF_CAP = 50000

export default memo(CsvResponseBody)

function CsvResponseBody({ rawBody, error, initialSearch = '', maxH = '420px' }) {
  const toast = useToast()
  const boxRef = useRef(null)

  const { parsed, pretty } = useMemo(() => {
    const raw = rawBody ?? ''
    if (!raw) return { parsed: undefined, pretty: '' }
    try { const p = JSON.parse(raw); return { parsed: p, pretty: JSON.stringify(p, null, 2) } }
    catch { return { parsed: undefined, pretty: String(raw) } }
  }, [rawBody])
  const isJson = parsed !== undefined && parsed !== null && typeof parsed === 'object'

  // Text is the default (fast to open, even for big responses); 🌳 Tree is
  // one click away for JSON.
  const [view, setView] = useState('text')
  useEffect(() => { if (!isJson) setView('text') }, [isJson])

  const [term, setTerm] = useState(initialSearch)
  const [q, setQ] = useState(initialSearch)                 // debounced
  useEffect(() => { setTerm(initialSearch); setQ(initialSearch) }, [initialSearch])
  useEffect(() => { const t = setTimeout(() => setQ(term.trim() ? term : ''), 200); return () => clearTimeout(t) }, [term])

  const [cur, setCur] = useState(0)
  useEffect(() => { setCur(0) }, [q, view])
  const [expandSignal, setExpandSignal] = useState({ action: null, version: 0 })

  // match count + which tree nodes hold matches (so they auto-expand)
  const { count, capped, matchSet } = useMemo(() => {
    if (!q) return { count: 0, capped: false, matchSet: undefined }
    if (view === 'tree' && isJson) {
      const c = countMatches(parsed, q, MAX_HIGHLIGHT_MATCHES, MATCH_LEAF_CAP)
      const s = buildMatchSet(parsed, q, MAX_HIGHLIGHT_MATCHES, MATCH_LEAF_CAP)
      return { count: c.count, capped: c.cappedByMatches || c.cappedByLeaves || s.cappedByMatches || s.cappedByLeaves, matchSet: s.matchSet }
    }
    const lower = pretty.toLowerCase(), t = q.toLowerCase()
    let n = 0, i = lower.indexOf(t)
    while (i !== -1 && n < MAX_HIGHLIGHT_MATCHES) { n++; i = lower.indexOf(t, i + t.length) }
    return { count: n, capped: n >= MAX_HIGHLIGHT_MATCHES, matchSet: undefined }
  }, [q, view, isJson, parsed, pretty])

  // scroll the current match into view -- scoped to THIS box, so it never
  // grabs a match from the main response panel or another open row
  const scrollTo = (idx, tries = 6) => {
    const el = boxRef.current?.querySelector(`mark[data-match-index="${idx}"]`)
    if (el) { el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'smooth' }); return }
    if (tries > 0) setTimeout(() => scrollTo(idx, tries - 1), 100)
  }
  useEffect(() => { if (q && count) scrollTo(0) }, [q, count, view]) // eslint-disable-line react-hooks/exhaustive-deps
  const go = (d) => {
    if (!count) return
    const n = (cur + d + count) % count
    setCur(n)
    scrollTo(n)
  }

  const copy = async () => {
    try {
      if (window.electronAPI?.writeClipboard) window.electronAPI.writeClipboard(pretty)
      else await navigator.clipboard.writeText(pretty)
      toast({ title: 'Response copied', status: 'success', duration: 1200, position: 'bottom-right' })
    } catch { /* ignore */ }
  }

  if (!pretty) {
    return <Text fontSize="11px" fontFamily={C.mono} color={error ? C.red : '#94a3b8'}>{error ? `Error: ${error}` : '(empty)'}</Text>
  }

  const segBtn = (key, label, disabled) => (
    <Button key={key} onClick={() => setView(key)} isDisabled={disabled} size="xs" h="22px" fontWeight={view === key ? 700 : 500}
      borderRadius={0} px={2.5} bg={view === key ? 'rgba(124,106,247,0.12)' : '#fff'} color={view === key ? C.pu : '#64748b'}
      _hover={{ bg: view === key ? 'rgba(124,106,247,0.16)' : '#f4f4fa' }}>{label}</Button>
  )

  return (
    <Box>
      {/* toolbar */}
      <Flex align="center" gap={1.5} mb={1.5} wrap="wrap">
        <Flex border={`1px solid ${C.border}`} borderRadius="6px" overflow="hidden">
          {segBtn('text', '📄 Text', false)}
          {segBtn('tree', '🌳 Tree', !isJson)}
        </Flex>
        {view === 'tree' && isJson && (
          <>
            <Button size="xs" h="22px" variant="ghost" color="#64748b" fontWeight="normal" onClick={() => setExpandSignal(s => ({ action: 'expand', version: s.version + 1 }))}>⊞ Expand all</Button>
            <Button size="xs" h="22px" variant="ghost" color="#64748b" fontWeight="normal" onClick={() => setExpandSignal(s => ({ action: 'collapse', version: s.version + 1 }))}>⊟ Collapse all</Button>
          </>
        )}
        <Box flex={1} />
        <InputGroup size="xs" w="230px">
          <InputLeftElement pointerEvents="none" h="24px" color="#94a3b8" fontSize="11px">🔍</InputLeftElement>
          <Input
            value={term} onChange={e => setTerm(e.target.value)} placeholder="Search this response"
            onKeyDown={e => {
              e.stopPropagation()
              if (e.key === 'Enter') { e.preventDefault(); go(e.shiftKey ? -1 : 1) }
              if (e.key === 'Escape') setTerm('')
            }}
            h="24px" borderRadius="6px" bg="#fff" fontSize="11px" borderColor={q && !count ? 'rgba(220,38,38,0.5)' : C.border}
          />
        </InputGroup>
        {q && (
          <Text fontSize="11px" fontFamily={C.mono} color={count ? '#475569' : C.red} minW="62px" textAlign="center">
            {count ? `${cur + 1} / ${count}${capped ? '+' : ''}` : 'no match'}
          </Text>
        )}
        <IconButton aria-label="Previous match" title="Previous (Shift+Enter)" icon={<span>↑</span>} size="xs" h="22px" minW="22px" variant="ghost" isDisabled={!count} onClick={() => go(-1)} />
        <IconButton aria-label="Next match" title="Next (Enter)" icon={<span>↓</span>} size="xs" h="22px" minW="22px" variant="ghost" isDisabled={!count} onClick={() => go(1)} />
        <Button size="xs" h="22px" variant="ghost" color="#64748b" fontWeight="normal" onClick={copy}>⧉ Copy</Button>
      </Flex>

      {/* body */}
      <Box ref={boxRef} maxH={maxH} overflow="auto" bg="#fff" border={`1px solid ${C.border}`} borderRadius="6px" px={view === 'tree' ? 1 : 3} py={2}>
        {view === 'tree' && isJson ? (
          <JsonTreeView data={parsed} searchTerm={q} currentMatchIndex={cur} matchSet={matchSet} expandAllSignal={expandSignal} />
        ) : (
          <Box as="pre" m={0} fontSize="11px" fontFamily={C.mono} color="#1a1a2e" whiteSpace="pre-wrap" wordBreak="break-all" lineHeight={1.6}>
            {q ? <TextWithMarks text={pretty} term={q} cur={cur} /> : pretty}
          </Box>
        )}
      </Box>
    </Box>
  )
}

function TextWithMarks({ text, term, cur }) {
  let idx = 0
  return (
    <>
      {highlightSegments(text, term).map((s, i) => {
        if (s.t !== 'match') return <Fragment key={i}>{s.v}</Fragment>
        const n = idx++
        const on = n === cur
        return (
          <Box as="mark" key={i} data-match-index={n} bg={on ? '#fb923c' : '#fef08a'} color="#1a1a2e"
            borderRadius="2px" px="1px" fontWeight={on ? 800 : 600} outline={on ? '2px solid #ea580c' : 'none'}>{s.v}</Box>
        )
      })}
    </>
  )
}
