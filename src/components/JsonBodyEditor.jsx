import { useState, useRef, useMemo, useEffect, useCallback, forwardRef, useImperativeHandle } from 'react'
import {
  EditorView, keymap, lineNumbers, drawSelection, highlightActiveLine, highlightActiveLineGutter,
  ViewPlugin, Decoration, MatchDecorator, placeholder as cmPlaceholder,
} from '@codemirror/view'
import { EditorState, Compartment } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { json as jsonLanguage } from '@codemirror/lang-json'
import { syntaxHighlighting, HighlightStyle, bracketMatching, foldGutter, codeFolding, indentOnInput } from '@codemirror/language'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { findPanel } from '../utils/cmFindPanel.js'
import { tags as t } from '@lezer/highlight'
import { Box, Flex, Button, Input, Text, Popover, PopoverTrigger, PopoverContent, PopoverBody, PopoverArrow, Tooltip } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { lookupVar, resolveDynamicVar } from '../utils/helpers.js'

// Request body editor.
//   Raw view = CodeMirror 6: renders only the visible lines, so editing stays
//   smooth even on multi-MB bodies (a plain <textarea> re-lays out the whole
//   text on every key -- measured ~75ms per Backspace at 450KB).
//   JSON bodies: two views — Raw (text, syntax-coloured) and Tree
//   (collapsible, values editable in place). Other bodies (raw text): the
//   Raw view only. Both views scroll inside a fixed area with visible
//   scrollbars, and every {{variable}} is coloured like in the URL bar:
//   green = has a value (or is a Postman dynamic var like {{$guid}}),
//   red = not set. Click a variable (Tree view, or the chips under the Raw
//   editor) to set its value.
//
// Props: value, onChange(text), json (bool), envVars, collectionVars,
//        onUpdateVar(key, value)

const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g
const SENTINEL = '__APM_VAR__'
const LINE_H = 20
const PAD_X = 12
const PAD_Y = 10
const FONT_SIZE = 12

const scrollbarSx = {
  scrollbarWidth: 'auto',
  '&::-webkit-scrollbar': { width: '10px', height: '10px' },
  '&::-webkit-scrollbar-track': { background: '#eef0f6', borderRadius: '6px' },
  '&::-webkit-scrollbar-thumb': { background: '#aab0c6', borderRadius: '6px', border: '2px solid #eef0f6' },
  '&::-webkit-scrollbar-thumb:hover': { background: C.pu },
  '&::-webkit-scrollbar-corner': { background: '#eef0f6' },
}

// ── variable helpers ─────────────────────────────────────────────────────────
function varState(name, envVars, collectionVars) {
  const v = lookupVar(name, envVars, collectionVars)
  if (v !== undefined && v !== '') return { ok: true, title: `= ${v}` }
  if (name.startsWith('$') && resolveDynamicVar(name) !== undefined) return { ok: true, title: 'dynamic value, generated on send' }
  return { ok: false, title: v === '' ? 'empty — click to set a value' : 'not set — click to set a value' }
}

// {{var}} used as a bare JSON value ("id": {{userId}}) isn't valid JSON.
// Swap those (only outside strings) for "__APM_VAR__name" so the text parses,
// and swap back when writing out.
export function protectBareVars(text) {
  let out = '', inStr = false, esc = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      out += ch
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; out += ch; continue }
    if (ch === '{' && text[i + 1] === '{') {
      const end = text.indexOf('}}', i + 2)
      if (end !== -1) {
        const name = text.slice(i + 2, end).trim()
        if (name && !/[{}]/.test(name)) { out += JSON.stringify(SENTINEL + name); i = end + 1; continue }
      }
    }
    out += ch
  }
  return out
}
export function unprotectBareVars(text) {
  return text.replace(new RegExp(`"${SENTINEL}((?:[^"\\\\]|\\\\.)*)"`, 'g'), (_, n) => `{{${JSON.parse(`"${n}"`)}}}`)
}
// Where exactly is a JSON text broken? Current V8 (Electron/Chrome/Node 22)
// no longer puts a position in JSON.parse errors, so find it ourselves with a
// tiny validator. Returns { pos, msg } for the first error.
function locateJsonError(t) {
  let i = 0
  const ws = () => { while (i < t.length && ' \t\n\r'.includes(t[i])) i++ }
  const fail = (msg) => { throw { pos: i, msg } }
  const str = () => {
    i++
    while (i < t.length) {
      const c = t[i]
      if (c === '"') { i++; return }
      if (c === '\\') { i += 2; continue }
      if (c === '\n') fail('Unterminated string')
      i++
    }
    fail('Unterminated string')
  }
  const val = () => {
    ws()
    const c = t[i]
    if (c === '{') {
      i++; ws()
      if (t[i] === '}') { i++; return }
      for (;;) {
        ws(); if (t[i] !== '"') fail(t[i] === '}' ? 'Trailing comma before }' : 'Expected a "key"')
        str(); ws(); if (t[i] !== ':') fail('Expected : after key'); i++
        val(); ws()
        if (t[i] === ',') { i++; continue }
        if (t[i] === '}') { i++; return }
        fail('Expected , or }')
      }
    }
    if (c === '[') {
      i++; ws()
      if (t[i] === ']') { i++; return }
      for (;;) {
        ws(); if (t[i] === ']') fail('Trailing comma before ]')
        val(); ws()
        if (t[i] === ',') { i++; continue }
        if (t[i] === ']') { i++; return }
        fail('Expected , or ]')
      }
    }
    if (c === '"') return str()
    const m = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?|^(true|false|null)/.exec(t.slice(i, i + 400))
    if (m && m[0]) { i += m[0].length; return }
    fail(i >= t.length ? 'Unexpected end of JSON' : `Unexpected ${JSON.stringify(t[i])}`)
  }
  try {
    val(); ws()
    if (i < t.length) fail('Unexpected text after the JSON value')
    return null
  } catch (e) { return e && typeof e.pos === 'number' ? e : { pos: 0, msg: 'Invalid JSON' } }
}

export function parseJsonWithVars(text) {
  const prot = protectBareVars(text)
  try { return { ok: true, data: JSON.parse(prot) } }
  catch (e) {
    const loc = locateJsonError(prot)
    if (!loc) return { ok: false, error: e.message }
    const before = prot.slice(0, loc.pos)
    const line = before.split('\n').length
    const col = loc.pos - before.lastIndexOf('\n')
    return { ok: false, error: `${loc.msg} (line ${line}, column ${col})`, line, col }
  }
}
export const formatJsonWithVars = (text, indent = 2) => {
  const r = parseJsonWithVars(text)
  if (!r.ok) return null
  return unprotectBareVars(indent ? JSON.stringify(r.data, null, indent) : JSON.stringify(r.data))
}

// ── colours (Raw + Tree views) ──
const COL = { key: '#7c3aed', str: '#0f766e', num: '#1d4ed8', lit: '#b45309', text: '#1a1a2e', punct: '#64748b' }

// ── variable chip + popover (shared by both views) ───────────────────────────
function VarChip({ name, envVars, collectionVars, onOpen, full }) {
  const st = varState(name, envVars, collectionVars)
  return (
    <Box as="button" type="button" onClick={e => { e.stopPropagation(); onOpen(name, e) }} title={st.title}
      display="inline-block" fontFamily={C.mono} fontSize="11.5px" fontWeight={700} lineHeight="1.35"
      color={st.ok ? C.green : C.red} bg={st.ok ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.07)'}
      border={`1px solid ${st.ok ? 'rgba(22,163,74,0.25)' : 'rgba(220,38,38,0.22)'}`} borderRadius="3px" px="3px"
      _hover={{ bg: st.ok ? 'rgba(22,163,74,0.16)' : 'rgba(220,38,38,0.14)' }}>
      {full ?? `{{${name}}}`}
    </Box>
  )
}

function VarPopover({ name, anchor, envVars, collectionVars, onSave, onClose }) {
  const [val, setVal] = useState(() => lookupVar(name, envVars, collectionVars) ?? '')
  return (
    <Box position="absolute" zIndex={400} top={`${anchor.top}px`} left={`${anchor.left}px`} w="280px"
      bg="#fff" borderWidth="1.5px" borderColor={C.border} borderRadius="10px" p={3} boxShadow="0 8px 32px rgba(0,0,0,0.15)"
      onClick={e => e.stopPropagation()}>
      <Flex align="center" justify="space-between" mb={2}>
        <Text fontSize="12px" fontWeight={700} color={C.pu} fontFamily={C.mono}>{`{{${name}}}`}</Text>
        <Button onClick={onClose} variant="ghost" size="xs" color="#94a3b8">✕</Button>
      </Flex>
      <Input autoFocus value={val} onChange={e => setVal(e.target.value)} placeholder={`Value for ${name}`}
        onKeyDown={e => { if (e.key === 'Enter') onSave(name, val); if (e.key === 'Escape') onClose() }}
        size="sm" bg="#f8f8fc" fontFamily={C.mono} fontSize="12px" mb={2} />
      <Flex gap={1.5}>
        <Button onClick={() => onSave(name, val)} flex={1} size="sm" bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }}>Save</Button>
        <Button onClick={onClose} size="sm" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal">Cancel</Button>
      </Flex>
    </Box>
  )
}

// ── Variables panel: one click on the {{ }} badge shows every variable with
// its value, editable right there (Enter or leaving the box saves).
// Environment variables win over the collection's own ones, and edits here
// go to the collection, so a value that comes from Environment variables is
// shown read-only with a pointer to where it can be changed.
function VarRow({ name, envVars, collectionVars, onSave }) {
  const fromEnv = envVars && Object.prototype.hasOwnProperty.call(envVars, name) && String(envVars[name] ?? '') !== ''
  const current = lookupVar(name, envVars, collectionVars) ?? ''
  const st = varState(name, envVars, collectionVars)
  const dynamic = name.startsWith('$') && resolveDynamicVar(name) !== undefined
  const [val, setVal] = useState(current)
  useEffect(() => { setVal(current) }, [current])
  const save = () => { if (val !== current) onSave(name, val) }
  return (
    <Box py={2} borderTop={`1px solid ${C.border}`} _first={{ borderTop: 'none' }}>
      <Flex align="center" gap={2} mb={1}>
        <Box w="7px" h="7px" borderRadius="50%" bg={st.ok ? C.green : C.red} flexShrink={0} />
        <Text fontFamily={C.mono} fontSize="12px" fontWeight={700} color={st.ok ? '#166534' : C.red}>{`{{${name}}}`}</Text>
        <Text ml="auto" fontSize="10px" color="#94a3b8">
          {dynamic ? 'generated on send' : fromEnv ? 'from Environment variables' : current !== '' ? 'collection variable' : 'not set'}
        </Text>
      </Flex>
      {dynamic ? null : fromEnv ? (
        <Tooltip label="Change it in Environment variables (left icon bar)" hasArrow fontSize="11px" openDelay={300}>
          <Text fontFamily={C.mono} fontSize="12px" color="#475569" bg="#f8f8fc" borderRadius="6px" px={2} py={1.5} noOfLines={1}>{current}</Text>
        </Tooltip>
      ) : (
        <Input value={val} onChange={e => setVal(e.target.value)} onBlur={save}
          onKeyDown={e => { if (e.key === 'Enter') { e.currentTarget.blur() } if (e.key === 'Escape') { setVal(current); e.currentTarget.blur() } }}
          placeholder={`Value for ${name}`} aria-label={`Value for ${name}`}
          size="sm" h="30px" bg="#fff" fontFamily={C.mono} fontSize="12px" borderRadius="6px"
          borderColor={st.ok ? C.border : 'rgba(220,38,38,0.45)'} _focusVisible={{ borderColor: C.pu, boxShadow: `0 0 0 1px ${C.pu}` }} />
      )}
    </Box>
  )
}

// ── Raw view (CodeMirror 6) ──────────────────────────────────────────────────
const jsonHighlight = HighlightStyle.define([
  { tag: t.propertyName, color: COL.key },
  { tag: t.string, color: COL.str },
  { tag: t.number, color: COL.num },
  { tag: [t.bool, t.null], color: COL.lit },
  { tag: [t.brace, t.squareBracket, t.separator, t.punctuation], color: COL.punct },
])

const varMarkOk = { color: `${C.green} !important`, backgroundColor: 'rgba(22,163,74,0.12)', borderRadius: '3px', boxShadow: 'inset 0 -1px 0 rgba(22,163,74,0.5)' }
const varMarkBad = { color: `${C.red} !important`, backgroundColor: 'rgba(220,38,38,0.10)', borderRadius: '3px', boxShadow: 'inset 0 -1px 0 rgba(220,38,38,0.5)' }

const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: `${FONT_SIZE}px`, backgroundColor: '#f8f8fc', color: COL.text },
  '&.cm-focused': { outline: 'none' },
  '.cm-scroller': { fontFamily: C.mono, lineHeight: `${LINE_H}px`, overflow: 'auto' },
  '.cm-content': { padding: `${PAD_Y}px 0`, caretColor: '#1a1a2e' },
  '.cm-line': { padding: `0 ${PAD_X}px 0 6px` },
  '.cm-gutters': { backgroundColor: '#f0f1f7', color: '#a0a6ba', borderRight: `1px solid ${C.border}` },
  '.cm-lineNumbers .cm-gutterElement': { minWidth: '30px', padding: '0 6px 0 4px' },
  '.cm-activeLine': { backgroundColor: 'rgba(124,106,247,0.045)' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(124,106,247,0.10)', color: '#64748b' },
  '.cm-selectionBackground, &.cm-focused .cm-selectionBackground': { backgroundColor: 'rgba(124,106,247,0.22) !important' },
  '.cm-foldGutter .cm-gutterElement': { color: '#94a3b8', cursor: 'pointer', padding: '0 3px' },
  '.cm-placeholder': { color: '#94a3b8' },
  '.cm-var-ok': varMarkOk, '.cm-var-missing': varMarkBad,
  '.cm-var-ok *, .cm-var-missing *': { color: 'inherit !important' },
  '.cm-scroller::-webkit-scrollbar': { width: '10px', height: '10px' },
  '.cm-scroller::-webkit-scrollbar-track': { background: '#eef0f6' },
  '.cm-scroller::-webkit-scrollbar-thumb': { background: '#aab0c6', borderRadius: '6px', border: '2px solid #eef0f6' },
  '.cm-scroller::-webkit-scrollbar-thumb:hover': { background: C.pu },
  '.cm-scroller::-webkit-scrollbar-corner': { background: '#eef0f6' },
})

// {{var}} marks: green = has a value, red = not set (same rules as the URL bar)
function variableMarks(getState) {
  const matcher = new MatchDecorator({
    regexp: /\{\{\s*([^{}]+?)\s*\}\}/g,
    decoration: (m) => {
      const st = getState(m[1])
      return Decoration.mark({
        class: st.ok ? 'cm-var-ok' : 'cm-var-missing',
        attributes: { title: `{{${m[1]}}} ${st.title}`, 'data-var': m[1] },
      })
    },
  })
  return ViewPlugin.fromClass(class {
    constructor(view) { this.decorations = matcher.createDeco(view) }
    update(u) { this.decorations = matcher.updateDeco(u, this.decorations) }
  }, { decorations: v => v.decorations })
}

const EDIT_DEBOUNCE_MS = 150

// value: text from the app (initial / external changes)
// onText(text): called ~150ms after typing stops, and at once on blur / flush()
const CodeBody = forwardRef(function CodeBody({ value, onText, json, wrap, placeholder, resetKey, envVars, collectionVars }, ref) {
  const hostRef = useRef(null)
  const viewRef = useRef(null)
  const onTextRef = useRef(onText)
  onTextRef.current = onText
  const timer = useRef(null)
  const lastEmitted = useRef(value)
  const comps = useRef({ lang: new Compartment(), wrap: new Compartment(), vars: new Compartment(), ph: new Compartment() })
  const varsRef = useRef({ envVars, collectionVars })
  varsRef.current = { envVars, collectionVars }
  const getVarState = useCallback((name) => varState(name, varsRef.current.envVars, varsRef.current.collectionVars), [])

  const emit = useCallback(() => {
    clearTimeout(timer.current); timer.current = null
    const v = viewRef.current; if (!v) return
    const text = v.state.doc.toString()
    if (text !== lastEmitted.current) { lastEmitted.current = text; onTextRef.current(text) }
  }, [])

  useImperativeHandle(ref, () => ({
    getText: () => viewRef.current?.state.doc.toString() ?? value,
    flush: emit,
    view: () => viewRef.current,
  }), [emit, value])

  // create once
  useEffect(() => {
    const c = comps.current
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(), foldGutter(), codeFolding(), highlightActiveLineGutter(), highlightActiveLine(),
          history(), drawSelection(), indentOnInput(), bracketMatching(), highlightSelectionMatches(),
          syntaxHighlighting(jsonHighlight),
          keymap.of([indentWithTab, ...defaultKeymap, ...historyKeymap, ...searchKeymap]),
          editorTheme,
          EditorView.contentAttributes.of({ 'aria-label': 'Request body', spellcheck: 'false' }),
          findPanel(),   // Ctrl+F: the app's own find bar
          c.lang.of(json ? jsonLanguage() : []),
          c.wrap.of(wrap ? EditorView.lineWrapping : []),
          c.vars.of(variableMarks(getVarState)),
          c.ph.of(placeholder ? cmPlaceholder(placeholder) : []),
          EditorView.updateListener.of(u => {
            if (!u.docChanged) return
            clearTimeout(timer.current)
            timer.current = setTimeout(emit, EDIT_DEBOUNCE_MS)
          }),
          EditorView.domEventHandlers({ blur: () => { emit() } }),
        ],
      }),
    })
    viewRef.current = view
    return () => { if (timer.current) emit(); view.destroy(); viewRef.current = null }
  }, [])   // eslint-disable-line react-hooks/exhaustive-deps

  // text changed from outside (another request, Beautify/Minify, Tree edit,
  // cURL paste): apply it only if it's genuinely new -- i.e. not just the app
  // echoing back what we emitted, and not a re-render with the old value while
  // you're typing (that would overwrite your keystrokes).
  useEffect(() => {
    const v = viewRef.current; if (!v) return
    if (value === lastEmitted.current) return
    lastEmitted.current = value
    clearTimeout(timer.current); timer.current = null
    const cur = v.state.doc.toString()
    if (value !== cur) v.dispatch({ changes: { from: 0, to: cur.length, insert: value } })
  }, [value])

  useEffect(() => { viewRef.current?.dispatch({ effects: comps.current.lang.reconfigure(json ? jsonLanguage() : []) }) }, [json])
  useEffect(() => { viewRef.current?.dispatch({ effects: comps.current.wrap.reconfigure(wrap ? EditorView.lineWrapping : []) }) }, [wrap])
  useEffect(() => { viewRef.current?.dispatch({ effects: comps.current.ph.reconfigure(placeholder ? cmPlaceholder(placeholder) : []) }) }, [placeholder])
  // variable values changed -> recolour
  const varsStamp = useMemo(() => JSON.stringify([envVars || {}, collectionVars || {}]), [envVars, collectionVars])
  useEffect(() => { viewRef.current?.dispatch({ effects: comps.current.vars.reconfigure(variableMarks(getVarState)) }) }, [varsStamp, getVarState])
  // Beautify / Minify: back to the start so the text is visible
  useEffect(() => {
    const v = viewRef.current; if (!v || !resetKey) return
    v.dispatch({ selection: { anchor: 0 }, effects: EditorView.scrollIntoView(0, { y: 'start', x: 'start' }) })
    v.scrollDOM.scrollTop = 0; v.scrollDOM.scrollLeft = 0
  }, [resetKey])

  return (
    <Box ref={hostRef} flex={1} minH="120px" borderWidth="1.5px" borderColor={C.border} borderRadius="8px" overflow="hidden"
      display="flex" flexDirection="column" sx={{ '& > .cm-editor': { flex: 1, minHeight: 0 } }} data-testid="body-editor" />
  )
})

// ── Tree view ────────────────────────────────────────────────────────────────
const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)

function setAtPath(root, path, newVal) {
  if (!path.length) return newVal
  const copy = Array.isArray(root) ? [...root] : { ...root }
  copy[path[0]] = setAtPath(root[path[0]], path.slice(1), newVal)
  return copy
}

function parseEdited(text) {
  const t = text.trim()
  const bare = /^\{\{\s*([^{}]+?)\s*\}\}$/.exec(t)
  if (bare) return SENTINEL + bare[1]                     // {{var}} -> bare variable value
  if (t === '') return ''
  try { return JSON.parse(t) } catch { return text }      // 12 / true / null / "x" as JSON, else plain string
}

// Default collapse rules, applied BEFORE the first render (doing this in an
// effect made the first render build every row of the whole document --
// measured 7s on a 20,000-item array): deeper than 2 levels, arrays over 50
// items and objects over 100 keys start collapsed.
function defaultCollapsed(data) {
  const s = new Set()
  const walk = (v, path, depth) => {
    const t = typeOf(v)
    if (t !== 'object' && t !== 'array') return
    const n = t === 'array' ? v.length : Object.keys(v).length
    if (depth >= 2 || (t === 'array' && n > 50) || (t === 'object' && n > 100 && depth > 0)) { s.add(JSON.stringify(path)); return }
    const entries = t === 'array' ? v.map((c, i) => [i, c]) : Object.entries(v)
    for (const [k, c] of entries) walk(c, [...path, k], depth + 1)
  }
  walk(data, [], 0)
  return s
}

// Flatten the visible part of the tree into rows (cheap: only walks into
// expanded nodes). Each row is one fixed-height line, which is what lets the
// view draw only the rows on screen.
function flattenRows(data, collapsed) {
  const rows = []
  const walk = (key, v, path, depth, isLast, isIndex) => {
    const pk = JSON.stringify(path)
    const t = typeOf(v)
    const isCont = t === 'object' || t === 'array'
    const open = isCont && !collapsed.has(pk)
    const count = isCont ? (t === 'array' ? v.length : Object.keys(v).length) : 0
    rows.push({ kind: isCont ? 'open' : 'leaf', pk, path, key, isIndex, v, t, depth, isLast, open, count })
    if (open) {
      const entries = t === 'array' ? v.map((c, i) => [i, c]) : Object.entries(v)
      entries.forEach(([k, c], i) => walk(k, c, [...path, k], depth + 1, i === entries.length - 1, t === 'array'))
      rows.push({ kind: 'close', pk: pk + '/end', depth, t, isLast })
    }
  }
  walk(null, data, [], 0, true, false)
  return rows
}

function TreeView({ data, onEdit, envVars, collectionVars, onOpenVar, compact }) {
  const [collapsed, setCollapsed] = useState(() => defaultCollapsed(data))
  const [editing, setEditing] = useState(null)          // path key
  const [draft, setDraft] = useState('')
  const scrollRef = useRef(null)
  const [vp, setVp] = useState({ top: 0, h: 600 })

  const rows = useMemo(() => flattenRows(data, collapsed), [data, collapsed])

  useEffect(() => {
    const el = scrollRef.current; if (!el) return
    const measure = () => setVp(v => ({ ...v, h: el.clientHeight || 600 }))
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure); ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const toggle = (pk) => setCollapsed(s => { const n = new Set(s); n.has(pk) ? n.delete(pk) : n.add(pk); return n })
  const setAll = (open) => {
    if (open) return setCollapsed(new Set())
    const s = new Set()
    const walk = (v, path) => {
      const t = typeOf(v); if (t !== 'object' && t !== 'array') return
      if (path.length) s.add(JSON.stringify(path))
      const entries = t === 'array' ? v.map((c, i) => [i, c]) : Object.entries(v)
      for (const [k, c] of entries) walk(c, [...path, k])
    }
    walk(data, []); setCollapsed(s)
  }

  const commit = (path) => { onEdit(setAtPath(data, path, parseEdited(draft))); setEditing(null) }

  const renderValue = (v, path) => {
    const pk = JSON.stringify(path)
    if (editing === pk) {
      return (
        <Input autoFocus size="xs" value={draft} onChange={e => setDraft(e.target.value)} onBlur={() => commit(path)}
          onKeyDown={e => { if (e.key === 'Enter') commit(path); if (e.key === 'Escape') setEditing(null) }}
          fontFamily={C.mono} fontSize="12px" h="18px" w="min(420px, 100%)" bg="#fff" borderColor={C.pu} />
      )
    }
    const startEdit = () => {
      setEditing(pk)
      setDraft(typeof v === 'string' ? (v.startsWith(SENTINEL) ? `{{${v.slice(SENTINEL.length)}}}` : v) : JSON.stringify(v))
    }
    const t = typeOf(v)
    let content
    if (t === 'string' && v.startsWith(SENTINEL)) {
      content = <VarChip name={v.slice(SENTINEL.length)} envVars={envVars} collectionVars={collectionVars} onOpen={onOpenVar} />
    } else if (t === 'string') {
      const shown = v.length > 400 ? v.slice(0, 400) + '…' : v      // very long strings: first 400 chars (edit to see all)
      const parts = []; let last = 0, i = 0
      for (const m of shown.matchAll(VAR_RE)) {
        if (m.index > last) parts.push(<span key={i++}>{shown.slice(last, m.index)}</span>)
        parts.push(<VarChip key={i++} name={m[1]} envVars={envVars} collectionVars={collectionVars} onOpen={onOpenVar} full={m[0]} />)
        last = m.index + m[0].length
      }
      if (last < shown.length) parts.push(<span key={i++}>{shown.slice(last)}</span>)
      content = <span style={{ color: COL.str }}>"{parts}"</span>
    } else {
      content = <span style={{ color: t === 'number' ? COL.num : COL.lit }}>{JSON.stringify(v)}</span>
    }
    return (
      <Box as="span" onDoubleClick={startEdit} title="Double-click to edit" cursor="text" borderRadius="3px"
        _hover={{ bg: 'rgba(124,106,247,0.07)' }} px="2px" whiteSpace="pre">
        {content}
      </Box>
    )
  }

  const rowStyle = (depth) => ({ height: `${LINE_H}px`, paddingLeft: `${depth * 16 + 4}px` })
  const renderRow = (r) => {
    if (r.kind === 'close') {
      return (
        <Flex key={r.pk} align="center" style={{ ...rowStyle(r.depth), paddingLeft: `${r.depth * 16 + 18}px` }} fontFamily={C.mono} fontSize={`${FONT_SIZE}px`} color={COL.punct} whiteSpace="nowrap">
          {r.t === 'array' ? ']' : '}'}{r.isLast ? '' : ','}
        </Flex>
      )
    }
    const isCont = r.kind === 'open'
    return (
      <Flex key={r.pk} align="center" style={rowStyle(r.depth)} pr={2} whiteSpace="nowrap" overflow="hidden"
        _hover={{ bg: 'rgba(0,0,0,0.025)' }} fontFamily={C.mono} fontSize={`${FONT_SIZE}px`}>
        <Box as="button" type="button" w="14px" flexShrink={0} color="#94a3b8" fontSize="9px" visibility={isCont ? 'visible' : 'hidden'}
          onClick={() => toggle(r.pk)} aria-label={r.open ? 'Collapse' : 'Expand'}>
          {r.open ? '▾' : '▸'}
        </Box>
        {r.key !== null && (
          <>
            <span style={{ color: r.isIndex ? '#94a3b8' : COL.key }}>{r.isIndex ? r.key : `"${r.key}"`}</span>
            <span style={{ color: COL.punct }}>: </span>
          </>
        )}
        {isCont ? (
          <Box as="span" color={COL.punct} cursor="pointer" onClick={() => toggle(r.pk)}>
            {r.t === 'array' ? '[' : '{'}
            {!r.open && (
              <>
                <Box as="span" color="#94a3b8" fontSize="11px" mx={1}>
                  {r.t === 'array' ? `${r.count} item${r.count === 1 ? '' : 's'}` : `${r.count} key${r.count === 1 ? '' : 's'}`}
                </Box>
                {r.t === 'array' ? ']' : '}'}{r.isLast ? '' : ','}
              </>
            )}
          </Box>
        ) : (
          <>{renderValue(r.v, r.path)}<span style={{ color: COL.punct }}>{r.isLast ? '' : ','}</span></>
        )}
      </Flex>
    )
  }

  // draw only the rows on screen (+ a buffer)
  const BUF = 40
  const first = Math.max(0, Math.floor(vp.top / LINE_H) - BUF)
  const last = Math.min(rows.length, Math.ceil((vp.top + vp.h) / LINE_H) + BUF)
  const visible = []
  for (let i = first; i < last; i++) visible.push(renderRow(rows[i]))

  return (
    <Flex direction="column" flex={1} minH="120px" borderWidth="1.5px" borderColor={C.border} borderRadius="8px" bg="#f8f8fc" overflow="hidden">
      <Flex gap={1.5} px={2} py={1} borderBottom={`1px solid ${C.border}`} bg="#f0f1f7" flexShrink={0} align="center">
        <Button size="xs" variant="ghost" color="#64748b" fontWeight="normal" onClick={() => setAll(true)} aria-label="Expand all" title="Expand all">{compact ? '⊞' : '⊞ Expand all'}</Button>
        <Button size="xs" variant="ghost" color="#64748b" fontWeight="normal" onClick={() => setAll(false)} aria-label="Collapse all" title="Collapse all">{compact ? '⊟' : '⊟ Collapse all'}</Button>
        {!compact && <Text ml="auto" fontSize="10px" color="#94a3b8">{rows.length.toLocaleString()} rows · double-click a value to edit</Text>}
      </Flex>
      <Box ref={scrollRef} flex={1} overflow="auto" sx={scrollbarSx} aria-label="JSON tree" position="relative"
        onScroll={e => { const top = e.currentTarget.scrollTop; setVp(v => (Math.abs(v.top - top) < 1 ? v : { ...v, top })) }}>
        <Box position="relative" style={{ height: `${rows.length * LINE_H + 12}px`, minWidth: '100%', width: 'max-content' }}>
          <Box position="absolute" left={0} right={0} style={{ top: `${first * LINE_H + 6}px` }} data-tree-rows>
            {visible}
          </Box>
        </Box>
      </Box>
    </Flex>
  )
}

// ── helpers for layout ───────────────────────────────────────────────────────
function useSize(ref) {
  const [size, setSize] = useState({ w: 1000, h: 600 })
  useEffect(() => {
    const el = ref.current; if (!el) return
    const measure = () => { const r = el.getBoundingClientRect(); setSize({ w: r.width || 1000, h: r.height || 600 }) }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure); ro.observe(el)
    return () => ro.disconnect()
  }, [ref])
  return size
}

const pill = (on) => ({
  size: 'xs', borderWidth: on ? '1.5px' : '1px', borderColor: on ? C.pu : C.border,
  bg: on ? 'rgba(124,106,247,0.08)' : '#fff', color: on ? C.pu : '#64748b', fontWeight: 600, flexShrink: 0,
})

// ── main component ───────────────────────────────────────────────────────────
// Props: value, onChange(text), json, envVars, collectionVars, onUpdateVar,
//        placeholder, leading (toolbar items shown first, e.g. body type)
export default function JsonBodyEditor({ value, onChange, json = true, envVars, collectionVars, onUpdateVar, placeholder, leading }) {
  const [view, setView] = useState(() => localStorage.getItem('apm_body_view') || 'raw')
  const [wrap, setWrap] = useState(() => localStorage.getItem('apm_body_wrap') === '1')
  const [pop, setPop] = useState(null)
  const [fmtError, setFmtError] = useState('')
  const [resetKey, setResetKey] = useState(0)
  const wrapRef = useRef(null)
  const { w: width, h: height } = useSize(wrapRef)
  const compact = width < 640
  // short editor: the Variables chip row would cost a whole line of editor
  // height -> show it as a dropdown in the toolbar instead
  const tight = height < 300

  useEffect(() => { try { localStorage.setItem('apm_body_view', view) } catch { /* ignore */ } }, [view])
  useEffect(() => { try { localStorage.setItem('apm_body_wrap', wrap ? '1' : '0') } catch { /* ignore */ } }, [wrap])

  // Typing stays local (instant) and is handed to the app ~150ms after you
  // stop, or immediately on blur / format / unmount -- so a keystroke doesn't
  // re-render the whole app and re-save every collection.
  const [draft, setDraft] = useState(value || '')
  const lastSent = useRef(value || '')
  const timer = useRef(null)
  // always the LATEST onChange: a delayed/unmount flush must not use a stale
  // closure (it would write back an old copy of the request and undo e.g. a
  // URL edit made in the meantime)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange
  const flush = useCallback((text) => {
    clearTimeout(timer.current); timer.current = null
    if (text !== lastSent.current) { lastSent.current = text; onChangeRef.current(text) }
  }, [])
  const draftRef = useRef(draft)
  draftRef.current = draft
  useEffect(() => {
    // value changed from outside (another request, import, Tree edit, cURL paste)
    if ((value || '') !== lastSent.current) {
      lastSent.current = value || ''
      clearTimeout(timer.current); timer.current = null
      setDraft(value || '')
    }
  }, [value])
  useEffect(() => () => { if (timer.current) { clearTimeout(timer.current); if (draftRef.current !== lastSent.current) onChangeRef.current(draftRef.current) } }, [])
  const codeRef = useRef(null)
  // CodeMirror already debounces; this is where its text reaches the app
  const onCodeText = (text) => { setDraft(text); if (fmtError) setFmtError(''); flush(text) }
  const currentText = () => codeRef.current?.getText() ?? draft

  const text = draft
  const parsed = useMemo(() => (json && view === 'tree' && text.trim() ? parseJsonWithVars(text) : null), [json, view, text])
  const vars = useMemo(() => [...new Set([...text.matchAll(VAR_RE)].map(m => m[1]))], [text])

  const format = (indent) => {
    const src = currentText()
    const out = formatJsonWithVars(src, indent)
    if (out === null) {
      const r = parseJsonWithVars(src)
      setFmtError(`Invalid JSON — ${r.error || 'check for a missing comma, quote, or bracket'}`)
      return
    }
    setFmtError('')
    setDraft(out); flush(out)
    // Minify puts everything on one line: wrap it so it's all visible, and
    // jump back to the start (the old view could be scrolled past line 1,
    // which made the body look empty).
    if (!indent) setWrap(true)
    setResetKey(k => k + 1)
    wrapRef.current?.scrollIntoView?.({ block: 'nearest' })
  }

  const openVar = useCallback((name, e) => {
    const wr = wrapRef.current?.getBoundingClientRect()
    const r = e?.currentTarget?.getBoundingClientRect?.()
    const top = r && wr ? r.bottom - wr.top + 4 : 40
    const left = r && wr ? Math.max(0, Math.min(r.left - wr.left, wr.width - 290)) : 12
    setPop({ name, top, left })
  }, [])
  const saveVar = (name, val) => { onUpdateVar?.(name, val); setPop(null) }

  const showTree = json && view === 'tree'

  return (
    <Flex ref={wrapRef} direction="column" flex={1} minH={0} position="relative" onClick={() => pop && setPop(null)}>
      {/* one toolbar row, wraps on narrow panes */}
      <Flex mb={2} gap={1.5} flexShrink={0} align="center" wrap="wrap" rowGap={1.5}>
        {leading}
        {json && (
          <Flex gap={1} ml={leading ? 1 : 0} pl={leading ? 2 : 0} borderLeft={leading ? `1px solid ${C.border}` : undefined}>
            <Button {...pill(view === 'raw')} onClick={() => setView('raw')} aria-pressed={view === 'raw'} aria-label="Text" title="Body as text">{compact ? '{ }' : '{ } Text'}</Button>
            <Button {...pill(view === 'tree')} onClick={() => { const cur = currentText(); setDraft(cur); flush(cur); setView('tree') }} aria-pressed={view === 'tree'} aria-label="Tree" title="Tree view">{compact ? '🌲' : '🌲 Tree'}</Button>
          </Flex>
        )}
        <Flex gap={1.5} ml="auto" align="center">
          {tight && vars.length > 0 && (() => {
            const missing = vars.filter(n => !varState(n, envVars, collectionVars).ok).length
            return (
              <Popover isLazy placement="bottom-end">
                <PopoverTrigger>
                  <Button {...pill(false)} aria-label={`Variables (${vars.length}${missing ? `, ${missing} not set` : ''})`} title="Variables used in the body — click to see and edit">
                    <Text as="span" fontFamily={C.mono}>{'{{ }}'}</Text>
                    <Text as="span" ml={1} color={missing ? C.red : C.green} fontWeight={700}>{missing ? `${missing}✕` : vars.length}</Text>
                  </Button>
                </PopoverTrigger>
                <PopoverContent w="320px" boxShadow="0 8px 30px rgba(0,0,0,0.15)" _focus={{ outline: 'none' }}>
                  <PopoverArrow />
                  <PopoverBody p={3} maxH="340px" overflowY="auto">
                    <Text fontSize="12px" fontWeight={700} color="#1a1a2e" mb={1}>Variables in this body</Text>
                    <Text fontSize="11px" color="#64748b" mb={1}>Type a value and press Enter — it's saved to this collection.</Text>
                    {vars.map(n => <VarRow key={n} name={n} envVars={envVars} collectionVars={collectionVars} onSave={(k, v) => onUpdateVar?.(k, v)} />)}
                  </PopoverBody>
                </PopoverContent>
              </Popover>
            )
          })()}
          {!showTree && (
            <Button {...pill(wrap)} onClick={() => setWrap(w => !w)} aria-pressed={wrap} aria-label="Wrap" title="Wrap long lines">{compact ? '↩' : '↩ Wrap'}</Button>
          )}
          {json && (
            <>
              <Button {...pill(false)} onClick={() => format(2)} fontWeight={700} aria-label="Beautify" title="Beautify" _hover={{ bg: 'rgba(124,106,247,0.08)', color: C.pu }}>{compact ? '✨' : '✨ Beautify'}</Button>
              <Button {...pill(false)} onClick={() => format(0)} fontWeight={700} aria-label="Minify" title="Minify" _hover={{ bg: 'rgba(124,106,247,0.08)', color: C.pu }}>{compact ? '▤' : '▤ Minify'}</Button>
            </>
          )}
        </Flex>
      </Flex>
      {fmtError && <Box fontSize="11px" color={C.red} mb={2} flexShrink={0}>{fmtError}</Box>}

      {showTree ? (
        !text.trim() ? (
          <Flex flex={1} minH="120px" align="center" justify="center" borderWidth="1.5px" borderColor={C.border} borderRadius="8px" bg="#f8f8fc" color="#94a3b8" fontSize="12px">
            Body is empty — type JSON in Raw view
          </Flex>
        ) : parsed?.ok ? (
          <TreeView data={parsed.data} envVars={envVars} collectionVars={collectionVars} onOpenVar={openVar} compact={compact}
            onEdit={d => { const out = unprotectBareVars(JSON.stringify(d, null, 2)); setDraft(out); flush(out) }} />
        ) : (
          <Flex flex={1} minH="120px" direction="column" align="center" justify="center" gap={2} borderWidth="1.5px" borderColor="rgba(220,38,38,0.3)"
            borderRadius="8px" bg="#fef7f7" fontSize="12px" p={4} textAlign="center">
            <Text color={C.red} fontWeight={600}>Can't show the tree — the body isn't valid JSON</Text>
            <Text color="#64748b" fontFamily={C.mono} fontSize="11px">{parsed?.error}</Text>
            <Button size="xs" variant="outline" borderColor={C.border} onClick={() => setView('raw')}>Fix it in Raw view</Button>
          </Flex>
        )
      ) : (
        <CodeBody ref={codeRef} value={text} onText={onCodeText} json={json} wrap={wrap} resetKey={resetKey}
          envVars={envVars} collectionVars={collectionVars} placeholder={placeholder} />
      )}

      {/* variables in the body -- one scrollable line, click to set */}
      {vars.length > 0 && !tight && (
        <Flex mt={2} gap={1.5} align="center" flexShrink={0} overflowX="auto" whiteSpace="nowrap" pb="2px" sx={scrollbarSx}>
          <Text fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".05em" flexShrink={0}>Variables</Text>
          {vars.map(n => <Box key={n} flexShrink={0}><VarChip name={n} envVars={envVars} collectionVars={collectionVars} onOpen={openVar} /></Box>)}
        </Flex>
      )}

      {pop && (
        <VarPopover key={pop.name} name={pop.name} anchor={pop} envVars={envVars} collectionVars={collectionVars}
          onSave={saveVar} onClose={() => setPop(null)} />
      )}
    </Flex>
  )
}
