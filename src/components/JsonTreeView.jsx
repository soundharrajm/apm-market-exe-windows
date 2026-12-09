import { useState, useEffect, useRef, Fragment } from 'react'
import { Box } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { highlightSegments } from '../searchUtils.js'

// Value-type colors, matching the existing palette in constants.jsx rather
// than introducing new colors -- purple for keys (same as header keys
// elsewhere in ResponseViewer), green for strings, blue for numbers, amber
// for booleans/null, consistent with common JSON-viewer conventions.
const colorFor = (value) => {
  if (value === null) return C.amber
  switch (typeof value) {
    case 'string':  return C.green
    case 'number':  return C.blue
    case 'boolean': return C.amber
    default:        return C.text
  }
}

const formatPrimitive = (value) => {
  if (value === null) return 'null'
  if (typeof value === 'string') return `"${value}"`
  return String(value)
}

// matchSet (a WeakSet of every object/array reference whose subtree
// contains at least one match) is now computed ONCE in ResponseViewer.jsx
// via buildMatchSet (searchUtils.js) and passed down here as a prop,
// rather than each JsonNode independently re-scanning its own subtree --
// or this component computing it internally -- on every render. Moved to
// searchUtils.js/ResponseViewer.jsx so the "check more" cap-resume state
// (see ResponseViewer.jsx) can be managed in one place, shared with
// countMatches' own capping.

function Arrow({ collapsed }) {
  return (
    <Box as="span" display="inline-block" w="12px" fontSize="9px" color={C.muted}
      transform={collapsed ? '' : 'rotate(90deg)'} transition="transform .12s"
      textAlign="center" userSelect="none">▶</Box>
  )
}

// Renders text with matching segments highlighted, when a search term is
// active. Falls back to plain text (no wrapper spans at all) when there's
// no search term, so this adds zero overhead/DOM noise in the normal,
// no-search case.
//
// matchCounterRef is a single ref object shared across the ENTIRE tree
// (assigned once at the JsonTreeView root, reset at the start of every
// render), incremented here every time a match is actually rendered. This
// is what lets each <mark> carry a stable, sequential data-match-index --
// with a large response (dozens of nested items), a match count alone
// doesn't help if there's no way to actually reach it; this index is what
// the parent ResponseViewer uses to scroll a specific match into view via
// document.querySelector, rather than leaving the user to manually scroll
// through everything to find it.
function Highlighted({ text, searchTerm, matchCounterRef, currentMatchIndex }) {
  if (!searchTerm) return <>{text}</>
  return (
    <>
      {highlightSegments(text, searchTerm).map((seg, i) => {
        if (seg.t !== 'match') return <Fragment key={i}>{seg.v}</Fragment>
        const idx = matchCounterRef.current++
        const isCurrent = idx === currentMatchIndex
        return (
          <Box
            as="mark"
            key={i}
            data-match-index={idx}
            bg={isCurrent ? '#fb923c' : '#fef08a'}
            color="#1a1a2e" borderRadius="3px" px="2px"
            fontWeight={isCurrent ? 800 : 600}
            outline={isCurrent ? '2px solid #ea580c' : 'none'}
            boxShadow={isCurrent ? '0 0 0 3px rgba(234,88,12,0.35)' : 'none'}
            sx={isCurrent ? { animation: 'apm-match-pulse 0.8s ease-out 3' } : undefined}
          >{seg.v}</Box>
        )
      })}
    </>
  )
}

function JsonNode({ keyName, value, isLast, depth = 0, searchTerm, matchSet, matchCounterRef, currentMatchIndex, expandAllSignal }) {
  const isContainer = value !== null && typeof value === 'object'
  // Cheap size check without building the full [key,value] entries array
  // yet -- just enough to decide the initial collapse state before doing
  // any heavier work.
  const rawSize = isContainer ? (Array.isArray(value) ? value.length : Object.keys(value).length) : 0
  // THIS is the actual fix for a response that crashes the tree view
  // despite being well under the byte-truncation cap: the previous
  // per-level 500-item cap only ever bounded ONE level's own direct
  // children. It did nothing to stop those children from ALSO being
  // wide containers that ALSO auto-expanded by default -- 500 top-level
  // items, each containing another 500-item array, auto-expanding
  // everywhere at once is 250,000+ actual DOM nodes despite the JSON
  // itself being small. Starting nested/wide containers collapsed means
  // expansion is always exactly one level at a time, entirely
  // user-driven, so it can never cascade into that multiplication on its
  // own -- clicking one container only ever reveals ITS direct children
  // (still capped at 500), never their descendants too.
  const [manuallyCollapsed, setManuallyCollapsed] = useState(isContainer && (depth >= 1 || rawSize > 20))

  // Reacts to Expand All/Collapse All exactly ONCE per click (the
  // version number is what makes this a one-shot trigger rather than a
  // persistent override) -- after this fires, manuallyCollapsed is just
  // this node's own independent state again, toggled normally by its
  // own click handler below. Previously expandAll was a boolean that
  // stayed permanently applied, which meant clicking an individual
  // node's arrow while "Collapse All" mode was active silently did
  // nothing -- the click DID update manuallyCollapsed internally, but
  // the displayed collapsed state was still being force-overridden by
  // the global flag regardless.
  useEffect(() => {
    if (!isContainer || !expandAllSignal || expandAllSignal.version === 0) return
    setManuallyCollapsed(expandAllSignal.action === 'collapse')
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [expandAllSignal?.version])

  // Force-expanded whenever there's an active search AND this exact
  // object/array reference is in the precomputed matchSet (O(1) lookup,
  // see buildMatchSet above) -- a match hidden inside a collapsed node is
  // worse than not finding it at all, since the user would see "N
  // matches" in the count but have no way to actually see where. This
  // doesn't touch the user's own manual collapse state -- clearing the
  // search reverts every node to exactly how they'd left it.
  const hasMatchInside = isContainer && searchTerm && matchSet.has(value)
  const collapsed = manuallyCollapsed && !hasMatchInside

  if (!isContainer) {
    return (
      <Box pl={3} whiteSpace="pre">
        {keyName !== null && (
          <Box as="span" color={C.pu} fontWeight={600}>
            "<Highlighted text={keyName} searchTerm={searchTerm} matchCounterRef={matchCounterRef} currentMatchIndex={currentMatchIndex} />"
          </Box>
        )}
        {keyName !== null && <Box as="span" color={C.muted}>: </Box>}
        <Box as="span" color={colorFor(value)}>
          {typeof value === 'string'
            ? <>"<Highlighted text={value} searchTerm={searchTerm} matchCounterRef={matchCounterRef} currentMatchIndex={currentMatchIndex} />"</>
            : <Highlighted text={formatPrimitive(value)} searchTerm={searchTerm} matchCounterRef={matchCounterRef} currentMatchIndex={currentMatchIndex} />}
        </Box>
        {!isLast && <Box as="span" color={C.muted}>,</Box>}
      </Box>
    )
  }

  const isArray = Array.isArray(value)
  const entries = isArray ? value.map((v, i) => [i, v]) : Object.entries(value)
  const openBracket  = isArray ? '[' : '{'
  const closeBracket = isArray ? ']' : '}'
  const itemLabel = entries.length === 1 ? 'item' : 'items'

  // A response can stay well under helpers.js's byte-size cap while still
  // containing thousands of small array items (a catalog feed's item
  // list, for example) -- unconditionally creating one JsonNode
  // component per entry is its own separate way to freeze the renderer,
  // independent of total byte size. Capped per level, with an explicit
  // "show N more" rather than silently hiding data forever. Note: a
  // search match sitting past this cutoff won't be found until the rest
  // is revealed -- an acceptable tradeoff against not rendering at all.
  const MAX_VISIBLE_ENTRIES = 500
  const [showAll, setShowAll] = useState(false)
  const hiddenCount = entries.length - MAX_VISIBLE_ENTRIES
  const visibleEntries = (!showAll && hiddenCount > 0) ? entries.slice(0, MAX_VISIBLE_ENTRIES) : entries

  return (
    <Box>
      <Box
        onClick={() => setManuallyCollapsed(c => !c)}
        pl={3} cursor="pointer" whiteSpace="pre" display="flex" alignItems="baseline" gap={0.5}
      >
        <Arrow collapsed={collapsed} />
        {keyName !== null && (
          <Box as="span" color={C.pu} fontWeight={600}>
            "<Highlighted text={keyName} searchTerm={searchTerm} matchCounterRef={matchCounterRef} currentMatchIndex={currentMatchIndex} />"
          </Box>
        )}
        {keyName !== null && <Box as="span" color={C.muted}>: </Box>}
        <Box as="span" color={C.muted}>{openBracket}</Box>
        {collapsed && entries.length > 0 && (
          <Box as="span" color="#94a3b8" fontStyle="italic" fontSize="11px">
            {'  '}{entries.length} {itemLabel}{'  '}
          </Box>
        )}
        {collapsed && (
          <Box as="span" color={C.muted}>{closeBracket}{!isLast && ','}</Box>
        )}
      </Box>

      {!collapsed && (
        <>
          <Box pl={5}>
            {visibleEntries.map(([k, v], i) => (
              <JsonNode
                key={k}
                keyName={isArray ? null : k}
                value={v}
                isLast={i === entries.length - 1}
                depth={depth + 1}
                searchTerm={searchTerm}
                matchSet={matchSet}
                matchCounterRef={matchCounterRef}
                currentMatchIndex={currentMatchIndex}
                expandAllSignal={expandAllSignal}
              />
            ))}
            {entries.length === 0 && (
              <Box pl={3} color="#94a3b8" fontStyle="italic" fontSize="11px">empty</Box>
            )}
            {!showAll && hiddenCount > 0 && (
              <Box
                pl={3} py={1} cursor="pointer" color={C.pu} fontSize="11px" fontWeight={600}
                onClick={() => setShowAll(true)}
              >
                Show {hiddenCount} more {hiddenCount === 1 ? 'item' : 'items'}…
              </Box>
            )}
          </Box>
          <Box pl={3} whiteSpace="pre">
            <Box as="span" color={C.muted}>{closeBracket}{!isLast && ','}</Box>
          </Box>
        </>
      )}
    </Box>
  )
}

const EMPTY_MATCH_SET = new WeakSet()

export default function JsonTreeView({ data, searchTerm, currentMatchIndex, matchSet = EMPTY_MATCH_SET, expandAllSignal = { action: null, version: 0 } }) {
  // Reset to 0 at the START of every render (not just on mount) --
  // JsonNode/Highlighted increment this synchronously as they render, in
  // the same top-to-bottom order the tree is walked, so match index 0 is
  // always literally the first match a reader would encounter scrolling
  // from the top. Using a plain ref (not state) here deliberately -- this
  // needs to update synchronously mid-render as children render, which
  // state updates can't do.
  const matchCounterRef = useRef(0)
  matchCounterRef.current = 0

  return (
    <Box fontSize="12px" fontWeight={600} fontFamily={C.mono} lineHeight={1.8}>
      <Box as="style">{'@keyframes apm-match-pulse { 0%,100% { box-shadow: 0 0 0 0 rgba(234,88,12,0.6) } 50% { box-shadow: 0 0 0 8px rgba(234,88,12,0) } }'}</Box>
      <JsonNode keyName={null} value={data} isLast={true} searchTerm={searchTerm} matchSet={matchSet} matchCounterRef={matchCounterRef} currentMatchIndex={currentMatchIndex} expandAllSignal={expandAllSignal} />
    </Box>
  )
}
