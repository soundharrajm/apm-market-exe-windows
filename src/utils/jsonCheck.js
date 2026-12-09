// ── JSON checker / formatter ───────────────────────────────────────────────
// checkJson(text)  → { ok, tree, error: { pos, line, col, message, hint }, warnings, stats }
// formatTree(tree, { indent, sortKeys })  → pretty / minified text
// repairJson(text) → { ok, tree, fixes: [..] , error }
//
// A hand-written parser instead of JSON.parse because:
//   • JSON.parse's messages differ between engines and rarely say WHY
//     ("Unexpected token" vs "missing comma after line 12").
//   • Formatting from the parse tree keeps numbers and strings exactly as
//     written -- JSON.parse turns 12345678901234567890 into
//     12345678901234567000 and would silently corrupt long IDs.

const ID_START = /[A-Za-z_$]/
const ID_CHAR = /[\w$]/

class JsonError extends Error {
  constructor(pos, message, hint) { super(message); this.pos = pos; this.hint = hint || '' }
}

export function lineStarts(text) {
  const starts = [0]
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) === 10) starts.push(i + 1)
  return starts
}
export function posToLineCol(starts, pos) {
  let lo = 0, hi = starts.length - 1
  while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (starts[mid] <= pos) lo = mid; else hi = mid - 1 }
  return { line: lo + 1, col: pos - starts[lo] + 1 }
}

const show = (c) => (c === undefined ? 'end of input'
  : c === '\n' ? 'a line break'
  : c === '\t' ? 'a tab'
  : `"${c}"`)

// ── strict parser ──────────────────────────────────────────────────────────
// Tree nodes:  { t:'o', e:[[keyRaw, node], …], pos }  { t:'a', v:[…], pos }  { t:'p', raw }
function parseStrict(src, starts) {
  const n = src.length
  let i = 0
  const warnings = []
  const lineOf = (p) => posToLineCol(starts, p).line

  const ws = () => {
    while (i < n) {
      const c = src[i]
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue }
      if (c === '﻿' && i === 0) { i++; continue }
      if (c === '/' && (src[i + 1] === '/' || src[i + 1] === '*')) {
        throw new JsonError(i, 'Comments are not allowed in JSON', 'Remove the // or /* … */ comment (or click "Fix errors").')
      }
      if (c === ' ' || c === '​' || c === ' ' || c === ' ' || c === '　' || c === '﻿') {
        throw new JsonError(i, 'Invisible non-standard space character', 'Delete it and type a normal space — it usually comes from copying out of a chat app or document.')
      }
      break
    }
  }

  const word = () => { const m = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 64)); return m ? m[0] : '' }

  const string = () => {
    const start = i
    i++
    while (i < n) {
      const c = src[i]
      if (c === '"') { i++; return src.slice(start, i) }
      if (c === '\\') {
        const e = src[i + 1]
        if (e === 'u') {
          if (!/^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) throw new JsonError(i, 'Invalid \\u escape — it needs exactly 4 hex digits', 'Example: \\u00e9')
          i += 6; continue
        }
        if (e !== undefined && '"\\/bfnrt'.includes(e)) { i += 2; continue }
        if (e === '\n' || e === '\r') throw new JsonError(i, 'A backslash before a line break is not allowed in JSON strings', 'Join the lines, or write \\n for a line break.')
        throw new JsonError(i, `Invalid escape "\\${e ?? ''}" inside a string`,
          e === "'" ? "Single quotes don't need escaping in JSON — just write '." : 'Allowed escapes: \\" \\\\ \\/ \\b \\f \\n \\r \\t \\uXXXX. For a literal backslash write \\\\ (common in Windows paths).')
      }
      if (c === '\n' || c === '\r') throw new JsonError(start, 'This string is not closed before the end of the line', `Add the closing " — or, if the text really spans lines, write the line break as \\n.`)
      if (c.charCodeAt(0) < 0x20) throw new JsonError(i, `${c === '\t' ? 'A tab' : 'A control character'} is not allowed inside a string`, c === '\t' ? 'Write it as \\t.' : 'Escape it as \\uXXXX.')
      i++
    }
    throw new JsonError(start, 'This string is never closed — missing the ending "', 'Add the closing double quote.')
  }

  const number = () => {
    const start = i
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i, i + 400))
    const after = src[i + (m ? m[0].length : 0)]
    if (m && !(after !== undefined && /[\w.]/.test(after))) { i += m[0].length; return { t: 'p', raw: m[0] } }
    const tok = /^[-+\w.]+/.exec(src.slice(i, i + 64))?.[0] ?? src[i]
    let msg = `"${tok}" is not a valid number`
    let hint = 'Valid examples: 0, -12, 3.14, 1e9.'
    if (/^-?0\d/.test(tok)) { msg = `Numbers can't have leading zeros ("${tok}")`; hint = 'Remove the leading 0, or put the value in quotes if it is an ID / code.' }
    else if (/^-?\d+\.$/.test(tok) || /\.(?!\d)/.test(tok)) { msg = `A number can't end with a decimal point ("${tok}")`; hint = `Write ${tok.replace(/\.$/, '')} or ${tok}0.` }
    else if (/^-?\./.test(tok)) { msg = `A number must start with a digit ("${tok}")`; hint = `Write ${tok.replace('.', '0.')}.` }
    else if (/^-?\d/.test(tok)) { msg = `"${tok}" is not a valid number`; hint = 'If it is text (an ID, a version, a date), put it in double quotes.' }
    throw new JsonError(start, msg, hint)
  }

  const value = (ctx) => {
    ws()
    const c = src[i]
    if (c === undefined) throw new JsonError(i, `Unexpected end of input — ${ctx || 'a value'} was expected`, 'The JSON looks cut off. Check the end of the text.')
    if (c === '{') return object()
    if (c === '[') return array()
    if (c === '"') return { t: 'p', raw: string() }
    if (c === "'") throw new JsonError(i, 'Strings must use double quotes, not single quotes', `Change '…' to "…" (or click "Fix errors").`)
    if (c === '“' || c === '”' || c === '‘' || c === '’') throw new JsonError(i, `Curly quote ${c} is not a valid JSON quote`, 'Replace it with a straight double quote ". This usually comes from Word, Slack or Notes.')
    if (c === '-' || c === '+' || c === '.' || (c >= '0' && c <= '9')) {
      if (c === '+') throw new JsonError(i, 'Numbers can\'t start with "+"', 'Remove the +.')
      return number()
    }
    if (ID_START.test(c)) {
      const w = word()
      if (w === 'true' || w === 'false' || w === 'null') { i += w.length; return { t: 'p', raw: w } }
      const fix = { True: 'true', False: 'false', TRUE: 'true', FALSE: 'false', None: 'null', NULL: 'null', Null: 'null', nil: 'null', undefined: 'null', NaN: 'null', Infinity: 'null' }[w]
      if (fix) throw new JsonError(i, `"${w}" is not valid JSON`, `Use ${fix}${/^(undefined|NaN|Infinity)$/.test(w) ? ' (or remove the field)' : ''}.`)
      throw new JsonError(i, `Unexpected text "${w}" — text values must be in double quotes`, `Write "${w}".`)
    }
    if (c === '}' || c === ']') throw new JsonError(i, `Unexpected "${c}" — ${ctx || 'a value'} was expected`, 'Is there an extra comma or colon just before it?')
    if (c === ',') throw new JsonError(i, 'Unexpected comma — a value was expected', 'There may be two commas in a row, or a missing value.')
    if (c === ':') throw new JsonError(i, 'Unexpected ":"', 'Colons only go between a property name and its value.')
    throw new JsonError(i, `Unexpected character ${show(c)}`, '')
  }

  const object = () => {
    const open = i
    i++
    const node = { t: 'o', e: [], pos: open }
    const seen = new Map()
    ws()
    if (src[i] === '}') { i++; return node }
    for (;;) {
      ws()
      const c = src[i]
      let keyRaw
      const keyPos = i
      if (c === '"') keyRaw = string()
      else if (c === "'") throw new JsonError(i, 'Property names must use double quotes, not single quotes', `Change '…' to "…" (or click "Fix errors").`)
      else if (c === '“' || c === '”' || c === '‘' || c === '’') throw new JsonError(i, `Curly quote ${c} is not a valid JSON quote`, 'Replace it with a straight double quote ".')
      else if (c !== undefined && ID_START.test(c)) { const w = word(); throw new JsonError(i, `Property names must be in double quotes (found ${w})`, `Write "${w}": … (or click "Fix errors").`) }
      else if (c === undefined) throw new JsonError(i, `Unexpected end of input — the object opened on line ${lineOf(open)} is never closed with "}"`, 'Add the missing } at the end.')
      else if (c === '}') throw new JsonError(i, 'Unexpected "}" — a property name was expected', '')
      else throw new JsonError(i, `Expected a property name in double quotes, found ${show(c)}`, '')

      const key = keyRaw
      if (seen.has(key)) warnings.push({ pos: keyPos, message: `Duplicate key ${key} (also on line ${lineOf(seen.get(key))}) — most parsers keep only the last one` })
      else seen.set(key, keyPos)

      ws()
      if (src[i] !== ':') {
        if (src[i] === '=') throw new JsonError(i, `Use ":" instead of "=" after ${key}`, '')
        throw new JsonError(i, `Expected ":" after property name ${key}, found ${show(src[i])}`, `Write ${key}: value`)
      }
      i++
      node.e.push([keyRaw, value(`a value for ${key}`)])
      const afterVal = i
      ws()
      const d = src[i]
      if (d === ',') {
        const comma = i
        i++
        ws()
        if (src[i] === '}') throw new JsonError(comma, 'Trailing comma — JSON does not allow a comma after the last property', 'Delete this comma.')
        continue
      }
      if (d === '}') { i++; return node }
      if (d === undefined) throw new JsonError(i, `Unexpected end of input — the object opened on line ${lineOf(open)} is never closed with "}"`, 'Add the missing } at the end.')
      if (d === '"' || d === "'" || ID_START.test(d)) throw new JsonError(afterVal, 'Missing comma after this property', `Add a "," here — the next property (line ${lineOf(i)}) starts without one.`)
      if (d === ']') throw new JsonError(i, `Mismatched bracket — found "]" but the object opened on line ${lineOf(open)} must be closed with "}"`, '')
      throw new JsonError(i, `Expected "," or "}" after a property value, found ${show(d)}`, '')
    }
  }

  const array = () => {
    const open = i
    i++
    const node = { t: 'a', v: [], pos: open }
    ws()
    if (src[i] === ']') { i++; return node }
    for (;;) {
      node.v.push(value('an array item'))
      const afterVal = i
      ws()
      const d = src[i]
      if (d === ',') {
        const comma = i
        i++
        ws()
        if (src[i] === ']') throw new JsonError(comma, 'Trailing comma — JSON does not allow a comma after the last array item', 'Delete this comma.')
        continue
      }
      if (d === ']') { i++; return node }
      if (d === undefined) throw new JsonError(i, `Unexpected end of input — the array opened on line ${lineOf(open)} is never closed with "]"`, 'Add the missing ] at the end.')
      if (d === '}') throw new JsonError(i, `Mismatched bracket — found "}" but the array opened on line ${lineOf(open)} must be closed with "]"`, '')
      if (d === '{' || d === '[' || d === '"' || d === '-' || (d >= '0' && d <= '9') || ID_START.test(d)) throw new JsonError(afterVal, 'Missing comma between array items', `Add a "," here — the next item (line ${lineOf(i)}) starts without one.`)
      if (d === ':') throw new JsonError(i, 'Unexpected ":" inside an array', 'Arrays hold plain values. If you meant key: value pairs, use { } instead of [ ].')
      throw new JsonError(i, `Expected "," or "]" after an array item, found ${show(d)}`, '')
    }
  }

  ws()
  if (i >= n) throw new JsonError(0, 'Nothing to check — paste some JSON', '')
  const tree = value()
  ws()
  if (i < n) {
    const c = src[i]
    throw new JsonError(i, `Unexpected ${c === '}' || c === ']' ? `extra "${c}"` : 'text'} after the end of the JSON`,
      c === '}' || c === ']' ? 'There is one closing bracket too many (or a missing opening one earlier).'
        : c === ',' ? 'Only one top-level value is allowed. To hold several, wrap them in [ ].'
          : 'Only one top-level value is allowed. To hold several, wrap them in [ ] separated by commas.')
  }
  return { tree, warnings }
}

function treeStats(tree) {
  let keys = 0, items = 0, depth = 0
  const walk = (nd, d) => {
    depth = Math.max(depth, d)
    if (nd.t === 'o') { keys += nd.e.length; nd.e.forEach(([, v]) => walk(v, d + 1)) }
    else if (nd.t === 'a') { items += nd.v.length; nd.v.forEach(v => walk(v, d + 1)) }
  }
  walk(tree, tree.t === 'p' ? 0 : 1)
  const type = tree.t === 'o' ? 'object' : tree.t === 'a' ? 'array'
    : tree.raw[0] === '"' ? 'string' : /^(true|false)$/.test(tree.raw) ? 'boolean' : tree.raw === 'null' ? 'null' : 'number'
  return { type, keys, items, depth }
}

export function checkJson(text) {
  const src = String(text ?? '')
  const starts = lineStarts(src)
  try {
    const { tree, warnings } = parseStrict(src, starts)
    return {
      ok: true, tree, error: null,
      warnings: warnings.map(w => ({ ...w, ...posToLineCol(starts, w.pos) })),
      stats: treeStats(tree),
    }
  } catch (e) {
    if (!(e instanceof JsonError)) throw e
    return { ok: false, tree: null, warnings: [], stats: null, error: { pos: e.pos, ...posToLineCol(starts, e.pos), message: e.message, hint: e.hint } }
  }
}

// ── printer (keeps every number / string exactly as written) ────────────────
const keyText = (raw) => { try { return JSON.parse(raw) } catch { return raw } }

export function formatTree(tree, { indent = 2, sortKeys = false } = {}) {
  const pad = indent === 'tab' ? '\t' : ' '.repeat(indent || 0)
  const pretty = indent !== 0
  const out = []
  const walk = (nd, level) => {
    if (nd.t === 'p') { out.push(nd.raw); return }
    const [o, c] = nd.t === 'o' ? ['{', '}'] : ['[', ']']
    const kids = nd.t === 'o'
      ? (sortKeys ? [...nd.e].sort((a, b) => { const x = keyText(a[0]), y = keyText(b[0]); return x < y ? -1 : x > y ? 1 : 0 }) : nd.e)
      : nd.v
    if (!kids.length) { out.push(o + c); return }
    out.push(o)
    kids.forEach((k, idx) => {
      if (pretty) out.push('\n' + pad.repeat(level + 1))
      if (nd.t === 'o') { out.push(k[0], pretty ? ': ' : ':'); walk(k[1], level + 1) }
      else walk(k, level + 1)
      if (idx < kids.length - 1) out.push(',')
    })
    if (pretty) out.push('\n' + pad.repeat(level))
    out.push(c)
  }
  walk(tree, 0)
  return out.join('')
}

// ── lenient parser for "Fix errors" ────────────────────────────────────────
// Accepts the usual near-JSON (JS object literals, Python dicts, copy-paste
// damage) and returns a strict tree plus a list of what was changed.
export function repairJson(text) {
  const src = String(text ?? '')
  const starts = lineStarts(src)
  const n = src.length
  let i = 0
  const fixes = []
  const fix = (pos, msg) => { if (fixes.length < 500) fixes.push({ ...posToLineCol(starts, pos), message: msg }) }
  const QUOTES = { '"': '"', "'": "'", '“': '”', '”': '”', '‘': '’', '’': '’', '`': '`' }

  const ws = () => {
    while (i < n) {
      const c = src[i]
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '﻿' || c === ' ' || c === '​' || c === ' ' || c === ' ' || c === '　') {
        if (c !== ' ' && c !== '\t' && c !== '\n' && c !== '\r' && !(c === '﻿' && i === 0)) fix(i, 'Removed an invisible space character')
        i++; continue
      }
      if (c === '/' && src[i + 1] === '/') { fix(i, 'Removed a // comment'); while (i < n && src[i] !== '\n') i++; continue }
      if (c === '/' && src[i + 1] === '*') { fix(i, 'Removed a /* */ comment'); const e = src.indexOf('*/', i + 2); i = e === -1 ? n : e + 2; continue }
      if (c === '#' ) { fix(i, 'Removed a # comment'); while (i < n && src[i] !== '\n') i++; continue }
      break
    }
  }

  const readString = () => {
    const q = src[i]
    const close = QUOTES[q]
    const start = i
    if (q !== '"') fix(i, q === "'" ? "Changed single quotes to double quotes" : q === '`' ? 'Changed backticks to double quotes' : 'Changed curly quotes to straight double quotes')
    i++
    let s = ''
    while (i < n) {
      const c = src[i]
      if (c === close || (close === '”' && c === '“') || (close === '’' && c === '‘')) { i++; return s }
      if (c === '\\') {
        const e = src[i + 1]
        const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', "'": "'", '`': '`' }
        if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(src.slice(i + 2, i + 6))) { s += String.fromCharCode(parseInt(src.slice(i + 2, i + 6), 16)); i += 6; continue }
        if (e !== undefined && e in map) { s += map[e]; i += 2; continue }
        if (e === '\n') { i += 2; continue }
        fix(i, `Kept a stray backslash as a literal "\\"`)
        s += '\\'; i++; continue
      }
      if (c === '\n' && q === '"') {
        // probably a missing closing quote: end the string at the line break
        fix(start, 'Added a missing closing quote')
        return s.replace(/\s+$/, '')
      }
      s += c; i++
    }
    fix(start, 'Added a missing closing quote')
    return s
  }

  const strNode = (s) => ({ t: 'p', raw: JSON.stringify(s) })

  const value = () => {
    ws()
    const c = src[i]
    if (c === undefined) return null
    if (c === '{') return object()
    if (c === '[') return array()
    if (c in QUOTES) return strNode(readString())
    const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i, i + 400))
    if (m && (c !== '.' || /\d/.test(src[i + 1]))) {
      const tok = m[0]
      i += tok.length
      if (/^0x[0-9a-f]+$/i.test(tok + (src.slice(i).match(/^x[0-9a-f]+/i)?.[0] || ''))) {
        const hex = src.slice(i).match(/^x[0-9a-f]+/i)[0]; i += hex.length
        fix(i - tok.length - hex.length, 'Converted a hex number to decimal')
        return { t: 'p', raw: String(parseInt(tok + hex, 16)) }
      }
      let norm = tok.replace(/^\+/, '')
      norm = norm.replace(/^(-?)0+(?=\d)/, '$1').replace(/^(-?)\./, '$10.').replace(/\.(?=$|[eE])/, '')
      if (norm !== tok) fix(i - tok.length, `Changed number ${tok} to ${norm}`)
      return { t: 'p', raw: norm }
    }
    const w = /^[A-Za-z_$][\w$]*/.exec(src.slice(i, i + 64))?.[0]
    if (w) {
      const start = i
      i += w.length
      if (w === 'true' || w === 'false' || w === 'null') return { t: 'p', raw: w }
      const lit = { True: 'true', False: 'false', TRUE: 'true', FALSE: 'false', None: 'null', NULL: 'null', Null: 'null', nil: 'null', undefined: 'null', NaN: 'null', Infinity: 'null' }[w]
      if (lit) { fix(start, `Changed ${w} to ${lit}`); return { t: 'p', raw: lit } }
      // bare word as a value → string up to the next delimiter on this line
      let j = i
      while (j < n && !/[,}\]\n]/.test(src[j])) j++
      const s = (w + src.slice(i, j)).trim()
      i = j
      fix(start, `Put quotes around ${s}`)
      return strNode(s)
    }
    return null
  }

  const readKey = () => {
    const c = src[i]
    if (c in QUOTES) return readString()
    const start = i
    let k = ''
    while (i < n && !/[:\s,{}[\]]/.test(src[i])) k += src[i++]
    if (k) fix(start, `Put double quotes around ${k}`)
    return k
  }

  const object = () => {
    const node = { t: 'o', e: [] }
    i++
    for (;;) {
      ws()
      const c = src[i]
      if (c === undefined) { fix(i, 'Added a missing "}" at the end'); return node }
      if (c === '}') { i++; return node }
      if (c === ']') { fix(i, 'Changed a mismatched "]" to "}"'); i++; return node }
      if (c === ',') { fix(i, 'Removed an extra comma'); i++; continue }
      const keyStart = i
      const key = readKey()
      if (!key && i === keyStart) { fix(i, `Removed unexpected ${show(c)}`); i++; continue }
      ws()
      if (src[i] === ':' || src[i] === '=') { if (src[i] === '=') fix(i, 'Changed "=" to ":"'); i++ }
      else fix(i, `Added a missing ":" after "${key}"`)
      const v = value()
      node.e.push([JSON.stringify(key), v || { t: 'p', raw: 'null' }])
      if (!v) fix(i, `Added null as the missing value of "${key}"`)
      ws()
      const d = src[i]
      if (d === ',') {
        const comma = i
        i++
        ws()
        if (src[i] === '}') fix(comma, 'Removed a trailing comma')
        continue
      }
      if (d === '}' || d === undefined || d === ']') continue
      fix(i, 'Added a missing comma')
    }
  }

  const array = () => {
    const node = { t: 'a', v: [] }
    i++
    for (;;) {
      ws()
      const c = src[i]
      if (c === undefined) { fix(i, 'Added a missing "]" at the end'); return node }
      if (c === ']') { i++; return node }
      if (c === '}') { fix(i, 'Changed a mismatched "}" to "]"'); i++; return node }
      if (c === ',') { fix(i, 'Removed an extra comma'); i++; continue }
      const before = i
      const v = value()
      if (!v) { if (i === before) { fix(i, `Removed unexpected ${show(c)}`); i++ } continue }
      node.v.push(v)
      ws()
      const d = src[i]
      if (d === ',') {
        const comma = i
        i++
        ws()
        if (src[i] === ']') fix(comma, 'Removed a trailing comma')
        continue
      }
      if (d === ']' || d === undefined || d === '}') continue
      fix(i, 'Added a missing comma')
    }
  }

  ws()
  // tolerate a JS wrapper like  const x = {…};  or  x = {…}
  const assign = /^(?:(?:const|let|var)\s+)?[A-Za-z_$][\w$.]*\s*=\s*(?=[{[])/.exec(src.slice(i))
  if (assign) { fix(i, 'Removed the variable assignment around the JSON'); i += assign[0].length }
  const tree = value()
  if (!tree) return { ok: false, tree: null, fixes, error: 'Could not find any JSON value to repair.' }
  ws()
  while (src[i] === ';') { i++; ws() }
  if (i < n) {
    return { ok: false, tree: null, fixes, error: `There is more text after the end of the JSON (line ${posToLineCol(starts, i).line}). Remove it or wrap everything in [ ] and try again.` }
  }
  // verify the output really is strict JSON
  const out = formatTree(tree, { indent: 2 })
  const check = checkJson(out)
  if (!check.ok) return { ok: false, tree: null, fixes, error: 'Could not repair this automatically.' }
  return { ok: true, tree, fixes, error: null }
}
