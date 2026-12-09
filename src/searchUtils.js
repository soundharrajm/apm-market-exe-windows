// Shared between ResponseViewer.jsx (plain text + JsonTreeView) for the
// "find in response" search feature.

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

export function countMatches(value, searchTerm, cap = MAX_HIGHLIGHT_MATCHES, maxLeaves = 50000) {
  if (!searchTerm) return { count: 0, cappedByMatches: false, cappedByLeaves: false }
  const term = searchTerm.toLowerCase()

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

export const MAX_LEAVES_CHECKED = 50000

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

export function countTotalLeaves(value) {
  if (value === null || value === undefined || typeof value !== 'object') return 1
  if (Array.isArray(value)) return value.reduce((sum, v) => sum + countTotalLeaves(v), 0)
  return Object.entries(value).reduce((sum, [, v]) => sum + 1 + countTotalLeaves(v), 0)
}
