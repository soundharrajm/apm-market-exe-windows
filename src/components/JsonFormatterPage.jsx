import { useState, useRef, useEffect, useMemo, useCallback } from 'react'
import {
  EditorView, keymap, lineNumbers, drawSelection, highlightActiveLine, highlightActiveLineGutter,
  Decoration, WidgetType, placeholder as cmPlaceholder,
} from '@codemirror/view'
import { EditorState, StateField, StateEffect } from '@codemirror/state'
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands'
import { json as jsonLanguage } from '@codemirror/lang-json'
import { syntaxHighlighting, defaultHighlightStyle, bracketMatching, foldGutter, codeFolding, indentOnInput } from '@codemirror/language'
import { searchKeymap, highlightSelectionMatches } from '@codemirror/search'
import { findPanel } from '../utils/cmFindPanel.js'
import { Box, Flex, Text, Button, Select, Checkbox, useToast } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { checkJson, formatTree, repairJson } from '../utils/jsonCheck.js'

// JSON Formatter / validator page ({ } next to the comparator in the top bar).
// Live-checks as you type: an invalid document shows the exact line and
// column, a plain-English reason and a hint, and the bad line is marked in
// the editor itself. Format / Minify / Sort keys keep numbers and strings
// exactly as written (long IDs are not rounded). "Fix errors" repairs the
// usual near-JSON: comments, single quotes, unquoted keys, trailing or
// missing commas, True/None, NaN/undefined, unclosed brackets.

const STORE_KEY = 'apm_json_formatter'
const STORE_MAX = 2_000_000

// ── editor decorations: error line, error char, inline message, warnings ────
const setMarks = StateEffect.define()
const marksField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes)
    for (const e of tr.effects) if (e.is(setMarks)) deco = e.value
    return deco
  },
  provide: f => EditorView.decorations.from(f),
})

class InlineMsg extends WidgetType {
  constructor(text) { super(); this.text = text }
  eq(o) { return o.text === this.text }
  toDOM() {
    const el = document.createElement('span')
    el.className = 'cm-jf-inline'
    el.textContent = `⟵ ${this.text}`
    return el
  }
  ignoreEvent() { return true }
}

function buildMarks(state, result) {
  const doc = state.doc
  const ranges = []
  if (result && !result.ok && result.error && doc.length >= 0) {
    const pos = Math.min(result.error.pos, doc.length)
    const line = doc.lineAt(pos)
    ranges.push(Decoration.line({ class: 'cm-jf-errline' }).range(line.from))
    if (pos < line.to) ranges.push(Decoration.mark({ class: 'cm-jf-errchar' }).range(pos, pos + 1))
    ranges.push(Decoration.widget({ widget: new InlineMsg(result.error.message), side: 1 }).range(line.to))
  }
  if (result?.ok) {
    for (const w of result.warnings || []) {
      if (w.pos > doc.length) continue
      ranges.push(Decoration.line({ class: 'cm-jf-warnline' }).range(doc.lineAt(w.pos).from))
    }
  }
  return Decoration.set(ranges, true)   // true = sort for us
}

const editorTheme = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px', backgroundColor: '#fff' },
  '.cm-scroller': { fontFamily: C.mono, lineHeight: '20px' },
  '.cm-gutters': { backgroundColor: '#fafafe', borderRight: `1px solid ${C.border}`, color: '#b4b9c8' },
  '.cm-activeLineGutter': { backgroundColor: 'rgba(124,106,247,0.08)', color: C.pu },
  '.cm-activeLine': { backgroundColor: 'rgba(124,106,247,0.035)' },
  '.cm-jf-errline': { backgroundColor: 'rgba(220,38,38,0.09) !important', boxShadow: `inset 3px 0 0 ${C.red}` },
  '.cm-jf-errchar': { backgroundColor: 'rgba(220,38,38,0.25)', borderBottom: `2px solid ${C.red}`, borderRadius: '2px' },
  '.cm-jf-warnline': { backgroundColor: 'rgba(217,119,6,0.08)' },
  '.cm-jf-inline': { color: C.red, fontFamily: 'Inter, system-ui, sans-serif', fontSize: '11px', fontWeight: 600, marginLeft: '14px', whiteSpace: 'nowrap' },
  '&.cm-focused': { outline: 'none' },
  '.cm-placeholder': { color: '#b4b9c8' },
})

function JsonEditor({ value, onChange, result, editorRef }) {
  const hostRef = useRef(null)
  const viewRef = useRef(null)
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    const view = new EditorView({
      parent: hostRef.current,
      state: EditorState.create({
        doc: value,
        extensions: [
          lineNumbers(), foldGutter(), codeFolding(), highlightActiveLineGutter(), highlightActiveLine(),
          drawSelection(), history(), indentOnInput(), bracketMatching(), highlightSelectionMatches(),
          jsonLanguage(), syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab]),
          cmPlaceholder('Paste or type JSON here…'),
          marksField, editorTheme, EditorView.lineWrapping,
          findPanel(),   // Ctrl+F: the app's own find bar
          EditorView.updateListener.of(u => { if (u.docChanged) onChangeRef.current(u.state.doc.toString()) }),
        ],
      }),
    })
    viewRef.current = view
    if (editorRef) {
      editorRef.current = {
        // replace the whole text as ONE undoable change
        setText: (t) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: t } }),
        goTo: (pos) => {
          const p = Math.min(Math.max(0, pos), view.state.doc.length)
          view.dispatch({ selection: { anchor: p }, effects: EditorView.scrollIntoView(p, { y: 'center' }) })
          view.focus()
        },
      }
    }
    return () => view.destroy()
  }, []) // eslint-disable-line react-hooks/exhaustive-deps

  // keep marks in sync with the latest check
  useEffect(() => {
    const view = viewRef.current
    if (!view) return
    view.dispatch({ effects: setMarks.of(buildMarks(view.state, result)) })
  }, [result])

  return <Box ref={hostRef} flex={1} minH={0} overflow="hidden" sx={{ '.cm-editor': { height: '100%' } }} />
}

// ── page ────────────────────────────────────────────────────────────────────
const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`)

export default function JsonFormatterPage() {
  const toast = useToast()
  const editorRef = useRef(null)
  const fileRef = useRef(null)
  const [text, setText] = useState(() => { try { return localStorage.getItem(STORE_KEY) || '' } catch { return '' } })
  const [indent, setIndent] = useState(() => { try { return localStorage.getItem(STORE_KEY + '_indent') || '2' } catch { return '2' } })
  const [sortKeys, setSortKeys] = useState(false)
  const [fixes, setFixes] = useState(null)     // [{line, col, message}] after "Fix errors"
  const [showFixes, setShowFixes] = useState(false)

  // check ~200ms after typing stops (instantly for small documents)
  const [checked, setChecked] = useState(text)
  useEffect(() => {
    const t = setTimeout(() => setChecked(text), text.length > 200_000 ? 400 : 120)
    return () => clearTimeout(t)
  }, [text])
  const result = useMemo(() => (checked.trim() ? checkJson(checked) : null), [checked])
  const isCurrent = checked === text

  useEffect(() => {
    const t = setTimeout(() => {
      try { if (text.length <= STORE_MAX) localStorage.setItem(STORE_KEY, text); else localStorage.removeItem(STORE_KEY) } catch { /* full */ }
    }, 500)
    return () => clearTimeout(t)
  }, [text])
  useEffect(() => { try { localStorage.setItem(STORE_KEY + '_indent', indent) } catch { /* ignore */ } }, [indent])

  const indentVal = indent === 'tab' ? 'tab' : Number(indent)
  const replace = (t) => { editorRef.current?.setText(t); setText(t); setChecked(t) }

  const requireValid = (verb) => {
    const r = checkJson(text)
    if (!text.trim()) { toast({ title: 'Nothing to ' + verb, status: 'info', duration: 1800 }); return null }
    if (!r.ok) {
      toast({ title: `Can't ${verb} — line ${r.error.line}, column ${r.error.col}`, description: `${r.error.message}. Fix it, or click "Fix errors".`, status: 'error', duration: 4500, isClosable: true })
      editorRef.current?.goTo(r.error.pos)
      return null
    }
    return r
  }

  const doFormat = () => { const r = requireValid('format'); if (r) { replace(formatTree(r.tree, { indent: indentVal, sortKeys })); setFixes(null) } }
  const doMinify = () => { const r = requireValid('minify'); if (r) { replace(formatTree(r.tree, { indent: 0, sortKeys })); setFixes(null) } }
  const doFix = () => {
    if (!text.trim()) return
    if (checkJson(text).ok) { toast({ title: 'Already valid JSON — nothing to fix', status: 'success', duration: 1800 }); return }
    const r = repairJson(text)
    if (!r.ok) {
      toast({ title: "Couldn't repair automatically", description: r.error, status: 'error', duration: 5000, isClosable: true })
      return
    }
    replace(formatTree(r.tree, { indent: indentVal, sortKeys }))
    setFixes(r.fixes)
    setShowFixes(false)
  }
  const doCopy = async () => {
    try {
      if (window.electronAPI?.writeClipboard) window.electronAPI.writeClipboard(text)
      else await navigator.clipboard.writeText(text)
      toast({ title: 'Copied', status: 'success', duration: 1200 })
    } catch { toast({ title: 'Copy failed', status: 'error', duration: 2000 }) }
  }
  const doDownload = () => {
    const blob = new Blob([text], { type: 'application/json' })
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = 'formatted.json'
    a.click()
    setTimeout(() => URL.revokeObjectURL(a.href), 1000)
  }
  const onUpload = (e) => {
    const f = e.target.files?.[0]
    e.target.value = ''
    if (!f) return
    f.text().then(t => { replace(t.replace(/^﻿/, '')); setFixes(null) })
  }
  const goTo = useCallback((pos) => editorRef.current?.goTo(pos), [])

  // the bad line, with a caret under the exact column
  const snippet = useMemo(() => {
    if (!result || result.ok) return null
    const lines = checked.split('\n')
    const ln = lines[result.error.line - 1] ?? ''
    const col = result.error.col - 1
    const start = Math.max(0, col - 60)
    const shown = (start ? '…' : '') + ln.slice(start, start + 120).replace(/\t/g, ' ') + (ln.length > start + 120 ? '…' : '')
    const caret = ' '.repeat(col - start + (start ? 1 : 0)) + '^'
    return { shown, caret }
  }, [result, checked])

  const tb = { size: 'xs', h: '26px', fontWeight: 600, variant: 'outline', borderColor: C.border, bg: '#fff' }
  const lineCount = useMemo(() => (text ? text.split('\n').length : 0), [text])

  return (
    <Flex direction="column" flex={1} overflow="hidden" minW={0}>
      {/* header */}
      <Flex align="center" justify="space-between" px={4} py={2.5} borderBottom={`1px solid ${C.border}`} flexShrink={0} gap={3}>
        <Text fontSize="14px" fontWeight={700} color={C.text}>JSON Formatter</Text>
        <Text fontSize="11px" color="#94a3b8" display={{ base: 'none', lg: 'block' }} textAlign="right">
          Checks as you type and shows the exact line and column of any error. Numbers are kept exactly as written.
        </Text>
      </Flex>

      {/* toolbar */}
      <Flex align="center" gap={1.5} px={3} py={2} borderBottom={`1px solid ${C.border}`} wrap="wrap" flexShrink={0} bg="#fafafe">
        <Button onClick={doFormat} {...tb} color={C.pu} title="Pretty-print (keeps numbers exactly)">✨ Format</Button>
        <Button onClick={doMinify} {...tb} color={C.pu} title="Remove all whitespace">📦 Minify</Button>
        <Button onClick={doFix} {...tb} color={result && !result.ok ? '#fff' : C.amber}
          bg={result && !result.ok ? C.amber : '#fff'} borderColor={result && !result.ok ? C.amber : C.border}
          _hover={{ opacity: 0.9 }}
          title="Repair comments, single quotes, unquoted keys, trailing/missing commas, True/None, unclosed brackets…">
          🛠 Fix errors
        </Button>
        <Box h="18px" w="1px" bg={C.border} mx={1} />
        <Flex align="center" gap={1}>
          <Text fontSize="11px" color="#94a3b8">Indent</Text>
          <Select value={indent} onChange={e => setIndent(e.target.value)} size="xs" w="78px" h="26px" borderRadius="6px" bg="#fff" fontSize="11px">
            <option value="2">2 spaces</option>
            <option value="4">4 spaces</option>
            <option value="tab">Tab</option>
          </Select>
        </Flex>
        <Checkbox isChecked={sortKeys} onChange={e => setSortKeys(e.target.checked)} size="sm" colorScheme="purple" ml={1}>
          <Text fontSize="11px" color="#64748b">Sort keys</Text>
        </Checkbox>
        <Box flex={1} />
        <Button onClick={() => fileRef.current?.click()} {...tb} color="#64748b" fontWeight="normal">↑ Open file</Button>
        <Button onClick={doDownload} {...tb} color="#64748b" fontWeight="normal" isDisabled={!text}>↓ Download</Button>
        <Button onClick={doCopy} {...tb} color="#64748b" fontWeight="normal" isDisabled={!text}>⧉ Copy</Button>
        <Button onClick={() => { replace(''); setFixes(null) }} {...tb} color="#64748b" fontWeight="normal" isDisabled={!text}>Clear</Button>
        <input ref={fileRef} type="file" accept=".json,.txt,application/json,text/plain" style={{ display: 'none' }} onChange={onUpload} />
      </Flex>

      {/* editor */}
      <Flex flex={1} minH={0} direction="column">
        <JsonEditor value={text} onChange={setText} result={result} editorRef={editorRef} />
      </Flex>

      {/* fixes applied */}
      {fixes && fixes.length > 0 && (
        <Box borderTop={`1px solid ${C.border}`} bg="rgba(22,163,74,0.05)" px={4} py={2} flexShrink={0} maxH="30vh" overflowY="auto">
          <Flex align="center" gap={2}>
            <Text fontSize="12px" fontWeight={700} color={C.green}>🛠 Fixed {fixes.length} issue{fixes.length === 1 ? '' : 's'}</Text>
            <Button size="xs" variant="link" color={C.green} fontWeight={600} fontSize="11px" onClick={() => setShowFixes(v => !v)}>
              {showFixes ? 'hide' : 'show what changed'}
            </Button>
            <Text fontSize="11px" color="#94a3b8">Ctrl+Z undoes the whole repair.</Text>
            <Box flex={1} />
            <Button size="xs" variant="ghost" color="#94a3b8" onClick={() => setFixes(null)}>✕</Button>
          </Flex>
          {showFixes && (
            <Box mt={1.5} fontSize="11px" fontFamily={C.mono} color="#475569">
              {fixes.map((f, k) => (
                <Text key={k} py="1px">
                  <Text as="span" color="#94a3b8">line {f.line}</Text>{'  '}{f.message}
                </Text>
              ))}
              <Text fontSize="10px" color="#94a3b8" mt={1} fontFamily="inherit">Line numbers refer to the text before the repair.</Text>
            </Box>
          )}
        </Box>
      )}

      {/* status / error panel */}
      <Box borderTop={`1px solid ${C.border}`} flexShrink={0} opacity={isCurrent ? 1 : 0.6} transition="opacity .15s">
        {!result ? (
          <Text px={4} py={2.5} fontSize="12px" color="#94a3b8">Paste JSON above — it's checked as you type.</Text>
        ) : result.ok ? (
          <Box px={4} py={2.5}>
            <Flex align="center" gap={3} wrap="wrap" fontSize="12px">
              <Text fontWeight={700} color={C.green}>✓ Valid JSON</Text>
              <Text color="#64748b">
                {result.stats.type}
                {result.stats.type === 'object' || result.stats.type === 'array' ? ` · ${result.stats.keys.toLocaleString()} keys · ${result.stats.items.toLocaleString()} array items · depth ${result.stats.depth}` : ''}
                {` · ${lineCount.toLocaleString()} lines · ${fmtBytes(new Blob([checked]).size)}`}
              </Text>
            </Flex>
            {result.warnings.length > 0 && (
              <Box mt={1.5}>
                {result.warnings.slice(0, 20).map((w, k) => (
                  <Text key={k} fontSize="11px" color={C.amber} cursor="pointer" _hover={{ textDecoration: 'underline' }} onClick={() => goTo(w.pos)}>
                    ⚠ Line {w.line}, column {w.col}: {w.message}
                  </Text>
                ))}
                {result.warnings.length > 20 && <Text fontSize="11px" color="#94a3b8">…and {result.warnings.length - 20} more</Text>}
              </Box>
            )}
          </Box>
        ) : (
          <Box px={4} py={2.5} bg="#fef2f2">
            <Flex align="flex-start" gap={3}>
              <Box flex={1} minW={0}>
                <Text fontSize="13px" fontWeight={700} color={C.red}>
                  ✗ Line {result.error.line}, column {result.error.col}: {result.error.message}
                </Text>
                {result.error.hint && <Text fontSize="12px" color="#7f1d1d" mt={0.5}>{result.error.hint}</Text>}
                {snippet && (
                  <Box as="pre" mt={1.5} fontFamily={C.mono} fontSize="11.5px" lineHeight="16px" color="#1a1a2e" bg="#fff"
                    border="1px solid rgba(220,38,38,0.2)" borderRadius="6px" px={2.5} py={1.5} overflowX="auto" whiteSpace="pre">
                    <Text as="span" color="#94a3b8">{String(result.error.line).padStart(4)} | </Text>{snippet.shown}{'\n'}
                    <Text as="span" color={C.red} fontWeight={700}>{'       ' + snippet.caret}</Text>
                  </Box>
                )}
              </Box>
              <Flex direction="column" gap={1.5} flexShrink={0}>
                <Button size="xs" onClick={() => goTo(result.error.pos)} bg={C.red} color="#fff" _hover={{ opacity: 0.9 }}>Go to line {result.error.line}</Button>
                <Button size="xs" onClick={doFix} variant="outline" borderColor={C.amber} color={C.amber}>🛠 Fix errors</Button>
              </Flex>
            </Flex>
          </Box>
        )}
      </Box>
    </Flex>
  )
}
