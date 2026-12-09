// Shared between ResponseViewer.jsx (plain text + JsonTreeView) for the
// "find in response" search feature.

// Splits text into {t:'text'|'match', v:string} segments around every
// case-insensitive occurrence of searchTerm, preserving the ORIGINAL
// casing of matched text (not the search term's casing) since this is
// for display, not for altering what the user actually sees.
// Cap on how many matches actually get wrapped in individual {t:'match'}
// segments (which become separate <mark> DOM elements in ResponseViewer.jsx/
// JsonTreeView.jsx) -- an extremely common search term (even a single
// letter) against several megabytes of dense JSON text can match tens of
// thousands of times. Creating that many React elements synchronously, on
// every keystroke with no debounce, is exactly the kind of DOM-explosion
// that freezes the renderer -- the same underlying problem as
// JsonTreeView's per-level item cap, just for search highlighting instead
// of tree structure. Everything past the cap is lumped into one plain-text
// tail segment: the text itself is never hidden or altered, only left
// un-highlighted beyond this point.
export const MAX_HIGHLIGHT_MATCHES = 500

export function highlightSegments(text, searchTerm) {
  if (!searchTerm || text === null || text === undefined) return [{ t: 'text', v: String(text ?? '') }]
  const str = String(text)
  const lowerStr = str.toLowerCase()
  const lowerTerm = searchTerm.toLowerCase()
  const segments = []
  let idx = 0
  let pos = lowerStr.indexOf(lowerTerm)
  if (pos === -1) return [{ t: 'text', v: str }]
  let matchesFound = 0
  while (pos !== -1) {
    if (matchesFound >= MAX_HIGHLIGHT_MATCHES) {
      segments.push({ t: 'text', v: str.slice(idx) })
      idx = str.length
      break
    }
    if (pos > idx) segments.push({ t: 'text', v: str.slice(idx, pos) })
    segments.push({ t: 'match', v: str.slice(pos, pos + searchTerm.length) })
    matchesFound++
    idx = pos + searchTerm.length
    pos = lowerStr.indexOf(lowerTerm, idx)
  }
  if (idx < str.length) segments.push({ t: 'text', v: str.slice(idx) })
  return segments
}

// Recursively checks whether ANY key or value anywhere inside a JSON
// value (object/array/primitive) contains searchTerm -- used to decide
// whether a collapsed JsonTreeView node should auto-expand, since a
// match hidden inside a collapsed node is worse than not finding it at
// all (the user would see "0 matches" even though one exists, just hidden).
export function containsMatch(value, searchTerm) {
  if (!searchTerm) return false
  const term = searchTerm.toLowerCase()
  if (value === null || value === undefined) return false
  if (typeof value !== 'object') {
    return String(value).toLowerCase().includes(term)
  }
  const entries = Array.isArray(value) ? value.map((v, i) => [i, v]) : Object.entries(value)
  return entries.some(([k, v]) => {
    if (typeof k === 'string' && k.toLowerCase().includes(term)) return true
    return containsMatch(v, searchTerm)
  })
}

// Counts every match occurrence across an arbitrary JSON value (keys AND
// values), used for the "N matches" indicator in the search bar.
export function countMatches(value, searchTerm, cap = MAX_HIGHLIGHT_MATCHES, maxLeaves = 50000) {
  if (!searchTerm) return { count: 0, cappedByMatches: false, cappedByLeaves: false }
  const term = searchTerm.toLowerCase()

  // Mutable running total in a closure, checked before continuing any
  // further recursion -- once it reaches the cap, every subsequent call
  // returns immediately without scanning anything else. This is what
  // makes a common term (matching almost everywhere) finish in roughly
  // constant time instead of walking the entire remaining tree just to
  // keep counting past the point the caller only ever displays "500+"
  // anyway.
  //
  // leavesChecked is the OTHER half of this -- for a RARE term, `total`
  // (matches found) may never reach `cap` at all, meaning the match-count
  // cap alone does nothing and the walk would still cover the entire
  // tree regardless. This bounds that separately: once this many leaf
  // values have been examined, stop -- even if the true count is lower
  // than what's actually shown, this is what prevents an unbounded
  // full-tree walk for a term that matches rarely or never.
  let total = 0
  let leavesChecked = 0

  const countIn = (s) => {
    if (total >= cap || leavesChecked >= maxLeaves || !s) return 0
    leavesChecked++
    const lower = String(s).toLowerCase()
    if (!lower.includes(term)) return 0
    let count = 0, idx = 0
    while (total + count < cap) {
      const pos = lower.indexOf(term, idx)
      if (pos === -1) break
      count++
      idx = pos + term.length
    }
    return count
  }

  const walk = (v) => {
    if (total >= cap || leavesChecked >= maxLeaves) return
    if (v === null || v === undefined) return
    if (typeof v !== 'object') { total += countIn(v); return }
    const entries = Array.isArray(v) ? v.map((item, i) => [i, item]) : Object.entries(v)
    for (const [k, item] of entries) {
      if (total >= cap || leavesChecked >= maxLeaves) return
      total += countIn(typeof k === 'string' ? k : '')
      if (total >= cap || leavesChecked >= maxLeaves) return
      walk(item)
    }
  }

  walk(value)
  return { count: total, cappedByMatches: total >= cap, cappedByLeaves: total < cap && leavesChecked >= maxLeaves, leavesChecked }
}

// Absolute ceiling on how many leaf VALUES get checked at all, regardless
// of how many matches are found -- this is what bounds the worst case for
// a RARE term, which can't short-circuit early the way a common one can
// (every leaf has to be checked to correctly conclude "no match here" for
// a subtree that truly has none). MAX_HIGHLIGHT_MATCHES alone only helps
// once enough matches have actually been found -- for a term that
// matches almost nothing, that might never happen.
export const MAX_LEAVES_CHECKED = 50000

// Builds a WeakSet of every object/array reference whose subtree contains
// at least one match, in ONE bottom-up pass -- used by JsonTreeView to
// decide which containers must stay expanded to keep a match visible.
// Capped the same way countMatches is (matches found OR leaves checked,
// whichever comes first) -- moved here from JsonTreeView.jsx so
// ResponseViewer.jsx can compute it once, alongside countMatches, and
// manage both caps' "check more" state in one place instead of each
// component tracking its own.
export function buildMatchSet(value, searchTerm, matchCap = MAX_HIGHLIGHT_MATCHES, leafCap = MAX_LEAVES_CHECKED) {
  const term = searchTerm.toLowerCase()
  const matchSet = new WeakSet()
  const counters = { matchesFound: 0, leavesChecked: 0 }

  const walk = (v) => {
    if (counters.matchesFound >= matchCap || counters.leavesChecked >= leafCap) return false
    if (v === null || v === undefined) return false
    if (typeof v !== 'object') {
      counters.leavesChecked++
      const isMatch = String(v).toLowerCase().includes(term)
      if (isMatch) counters.matchesFound++
      return isMatch
    }
    const entries = Array.isArray(v) ? v : Object.entries(v).map(([, val]) => val)
    const keys = Array.isArray(v) ? null : Object.keys(v)
    let found = false
    for (let i = 0; i < entries.length; i++) {
      if (counters.matchesFound >= matchCap || counters.leavesChecked >= leafCap) break
      if (keys) {
        counters.leavesChecked++
        if (keys[i].toLowerCase().includes(term)) { found = true; counters.matchesFound++ }
      }
      if (walk(entries[i])) found = true
    }
    if (found) matchSet.add(v)
    return found
  }

  walk(value)
  return {
    matchSet,
    cappedByMatches: counters.matchesFound >= matchCap,
    cappedByLeaves: counters.matchesFound < matchCap && counters.leavesChecked >= leafCap,
    leavesChecked: counters.leavesChecked,
  }
}

// Counts the total number of leaf VALUES in a JSON structure (keys don't
// count, only actual leaf values) -- a ONE-TIME walk of the whole tree,
// computed once per response (memoized on parsedJson alone, independent
// of any search term), used purely to show real progress: "checked X of
// Y total leaves" instead of an open-ended "click Search further again"
// with no sense of how much of the response is even left. This is a
// single full-tree pass regardless of search activity, which is
// acceptable since it only runs once per response, not once per
// keystroke/search the way countMatches/buildMatchSet do.
export function countTotalLeaves(value) {
  if (value === null || value === undefined || typeof value !== 'object') return 1
  if (Array.isArray(value)) return value.reduce((sum, v) => sum + countTotalLeaves(v), 0)
  // Objects: count both the KEY itself (buildMatchSet/countMatches check
  // keys with their own .includes() call, so a key counts toward
  // leavesChecked there too) and the key's value -- matching that
  // definition exactly is what keeps this comparable as a percentage.
  return Object.entries(value).reduce((sum, [, v]) => sum + 1 + countTotalLeaves(v), 0)
}
