// Find bar for the code editors (request body, JSON Formatter), opened with
// Ctrl+F / Cmd+F. Replaces CodeMirror's plain built-in search box, which was
// tiny and unstyled, with one that matches the app: a roomy search field, a
// "3 of 12" match count, Aa / .* / whole-word toggles, previous / next, and an
// optional replace row (only in editors you can type in).
//
// Keys inside the bar: Enter / F3 = next, Shift+Enter / Shift+F3 = previous,
// Esc = close; in the replace field Enter = replace, Ctrl+Enter = replace all.
import { EditorView } from '@codemirror/view'
import {
  search, SearchQuery, setSearchQuery, getSearchQuery,
  findNext, findPrevious, replaceNext, replaceAll, selectMatches, closeSearchPanel,
} from '@codemirror/search'

const PU = '#7C6AF7'
const MAX_COUNT = 10000   // counting stops here on huge documents ("10000+")

const el = (tag, props = {}, kids = []) => {
  const n = document.createElement(tag)
  Object.entries(props).forEach(([k, v]) => {
    if (k === 'style') Object.assign(n.style, v)
    else if (k.startsWith('on')) n.addEventListener(k.slice(2).toLowerCase(), v)
    else if (v != null) n.setAttribute(k, v)
  })
  kids.forEach(k => n.append(k))
  return n
}

function countMatches(state, query) {
  if (!query.valid || !query.search) return { total: 0, current: 0, capped: false }
  const sel = state.selection.main
  let total = 0, current = 0
  const cur = query.getCursor(state)
  for (let m = cur.next(); !m.done; m = cur.next()) {
    total++
    if (m.value.from === sel.from && m.value.to === sel.to) current = total
    if (total >= MAX_COUNT) return { total, current, capped: true }
  }
  return { total, current, capped: false }
}

function createPanel(view) {
  const readOnly = view.state.readOnly
  const q0 = getSearchQuery(view.state)
  let showReplace = false

  const input = el('input', {
    class: 'apm-find-input', type: 'text', placeholder: 'Find', 'aria-label': 'Find',
    'main-field': 'true', spellcheck: 'false', autocomplete: 'off',
  })
  input.value = q0.search
  const replaceInput = el('input', {
    class: 'apm-find-input', type: 'text', placeholder: 'Replace with', 'aria-label': 'Replace with', spellcheck: 'false', autocomplete: 'off',
  })
  replaceInput.value = q0.replace

  const toggle = (label, title, on) => {
    const b = el('button', { type: 'button', class: 'apm-find-toggle', title, 'aria-label': title, 'aria-pressed': String(!!on) })
    b.textContent = label
    return b
  }
  const caseBtn = toggle('Aa', 'Match case', q0.caseSensitive)
  const regexBtn = toggle('.*', 'Regular expression', q0.regexp)
  const wordBtn = toggle('W', 'Whole word', q0.wholeWord)
  const count = el('span', { class: 'apm-find-count', 'aria-live': 'polite' })

  const iconBtn = (label, title, onClick) => {
    const b = el('button', { type: 'button', class: 'apm-find-btn', title, 'aria-label': title, onClick })
    b.textContent = label
    return b
  }

  const query = () => new SearchQuery({
    search: input.value, replace: replaceInput.value,
    caseSensitive: caseBtn.getAttribute('aria-pressed') === 'true',
    regexp: regexBtn.getAttribute('aria-pressed') === 'true',
    wholeWord: wordBtn.getAttribute('aria-pressed') === 'true',
  })
  const commit = () => {
    const q = query()
    if (!q.eq(getSearchQuery(view.state))) view.dispatch({ effects: setSearchQuery.of(q) })
  }
  const refresh = () => {
    const q = getSearchQuery(view.state)
    const { total, current, capped } = countMatches(view.state, q)
    const bad = q.search && !q.valid
    count.textContent = !q.search ? '' : bad ? 'Bad pattern' : total === 0 ? 'No results'
      : `${current ? current.toLocaleString() : '–'} of ${total.toLocaleString()}${capped ? '+' : ''}`
    count.style.color = bad || (q.search && total === 0) ? '#dc2626' : '#64748b'
    input.style.borderColor = bad || (q.search && total === 0) ? 'rgba(220,38,38,0.55)' : ''
  }
  ;[caseBtn, regexBtn, wordBtn].forEach(b => b.addEventListener('click', () => {
    b.setAttribute('aria-pressed', String(b.getAttribute('aria-pressed') !== 'true'))
    commit(); input.focus()
  }))
  input.addEventListener('input', () => { commit(); refresh() })
  replaceInput.addEventListener('input', commit)
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); (e.shiftKey ? findPrevious : findNext)(view); refresh() }
    else if (e.key === 'Escape') { e.preventDefault(); closeSearchPanel(view); view.focus() }
  })
  replaceInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); commit(); (e.ctrlKey || e.metaKey ? replaceAll : replaceNext)(view); refresh() }
    else if (e.key === 'Escape') { e.preventDefault(); closeSearchPanel(view); view.focus() }
  })

  const prev = iconBtn('↑', 'Previous match (Shift+Enter)', () => { commit(); findPrevious(view); refresh() })
  const next = iconBtn('↓', 'Next match (Enter)', () => { commit(); findNext(view); refresh() })
  const all = iconBtn('All', 'Select every match', () => { commit(); selectMatches(view); view.focus() })
  all.classList.add('apm-find-text')
  const close = iconBtn('✕', 'Close (Esc)', () => { closeSearchPanel(view); view.focus() })

  const replaceRow = el('div', { class: 'apm-find-row apm-find-replace' }, [
    replaceInput,
    (() => { const b = iconBtn('Replace', 'Replace this match (Enter)', () => { commit(); replaceNext(view); refresh() }); b.classList.add('apm-find-text'); return b })(),
    (() => { const b = iconBtn('Replace all', 'Replace every match (Ctrl+Enter)', () => { commit(); replaceAll(view); refresh() }); b.classList.add('apm-find-text'); return b })(),
  ])
  replaceRow.style.display = 'none'
  const replaceToggle = readOnly ? null : iconBtn('⇄', 'Show replace', () => {
    showReplace = !showReplace
    replaceRow.style.display = showReplace ? 'flex' : 'none'
    replaceToggle.setAttribute('aria-pressed', String(showReplace))
    replaceToggle.title = showReplace ? 'Hide replace' : 'Show replace'
    ;(showReplace ? replaceInput : input).focus()
  })
  if (replaceToggle) replaceToggle.setAttribute('aria-pressed', 'false')

  const findRow = el('div', { class: 'apm-find-row' }, [
    el('div', { class: 'apm-find-field' }, [el('span', { class: 'apm-find-icon', 'aria-hidden': 'true' }, ['⌕']), input, count]),
    caseBtn, regexBtn, wordBtn,
    el('span', { class: 'apm-find-sep' }),
    prev, next, all,
    ...(replaceToggle ? [replaceToggle] : []),
    close,
  ])
  const dom = el('div', { class: 'apm-find', role: 'search' }, [findRow, ...(readOnly ? [] : [replaceRow])])
  // Ctrl/Cmd+F again selects the search text; F3 / Ctrl+G = next, with Shift = previous
  dom.addEventListener('keydown', e => {
    const mod = e.ctrlKey || e.metaKey, k = e.key.toLowerCase()
    if (mod && k === 'f') { e.preventDefault(); input.focus(); input.select() }
    else if (e.key === 'F3' || (mod && k === 'g')) { e.preventDefault(); commit(); (e.shiftKey ? findPrevious : findNext)(view); refresh() }
    // keep the editor's own shortcuts (Ctrl+Z etc.) out of the bar's fields
    e.stopPropagation()
  })

  return {
    dom, top: true,
    mount() { input.select(); refresh() },
    update(u) {
      for (const tr of u.transactions) for (const ef of tr.effects) {
        if (ef.is(setSearchQuery) && !ef.value.eq(query())) {
          input.value = ef.value.search; replaceInput.value = ef.value.replace
          caseBtn.setAttribute('aria-pressed', String(ef.value.caseSensitive))
          regexBtn.setAttribute('aria-pressed', String(ef.value.regexp))
          wordBtn.setAttribute('aria-pressed', String(ef.value.wholeWord))
        }
      }
      if (u.docChanged || u.selectionSet || u.transactions.some(tr => tr.effects.some(e => e.is(setSearchQuery)))) refresh()
    },
  }
}

const findTheme = EditorView.theme({
  '.cm-panels.cm-panels-top': { borderBottom: '1px solid #E4E5F0', background: '#FAFAFE' },
  '.apm-find': { padding: '7px 10px', display: 'flex', flexDirection: 'column', gap: '6px', fontFamily: 'inherit' },
  '.apm-find-row': { display: 'flex', alignItems: 'center', gap: '4px' },
  '.apm-find-field': { position: 'relative', flex: '1 1 220px', maxWidth: '420px', minWidth: '140px', display: 'flex', alignItems: 'center' },
  '.apm-find-icon': { position: 'absolute', left: '9px', color: '#94a3b8', fontSize: '14px', pointerEvents: 'none' },
  '.apm-find-input': {
    width: '100%', height: '30px', boxSizing: 'border-box', padding: '0 10px', fontSize: '12.5px',
    border: '1px solid #D8DAE8', borderRadius: '6px', background: '#fff', color: '#1a1a2e', outline: 'none',
    fontFamily: "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace",
  },
  '.apm-find-field .apm-find-input': { paddingLeft: '28px', paddingRight: '86px' },
  '.apm-find-replace .apm-find-input': { flex: '1 1 220px', maxWidth: '420px', minWidth: '140px', width: 'auto' },
  '.apm-find-input:focus': { borderColor: PU, boxShadow: '0 0 0 3px rgba(124,106,247,0.15)' },
  '.apm-find-count': { position: 'absolute', right: '9px', fontSize: '11px', color: '#64748b', pointerEvents: 'none', whiteSpace: 'nowrap', fontFamily: 'inherit' },
  '.apm-find-toggle, .apm-find-btn': {
    height: '28px', minWidth: '28px', padding: '0 7px', borderRadius: '6px', border: '1px solid transparent',
    background: 'transparent', color: '#475569', fontSize: '12px', fontWeight: '600', cursor: 'pointer',
    display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontFamily: 'inherit', lineHeight: '1',
  },
  '.apm-find-toggle': { fontFamily: "'JetBrains Mono', ui-monospace, Menlo, Consolas, monospace" },
  '.apm-find-toggle:hover, .apm-find-btn:hover': { background: '#EEF0F6' },
  '.apm-find-toggle[aria-pressed="true"], .apm-find-btn[aria-pressed="true"]': {
    background: 'rgba(124,106,247,0.12)', color: PU, borderColor: 'rgba(124,106,247,0.4)',
  },
  '.apm-find-text': { padding: '0 10px', border: '1px solid #D8DAE8', background: '#fff', fontWeight: '500' },
  '.apm-find-sep': { width: '1px', height: '18px', background: '#E4E5F0', margin: '0 3px' },
  // matches in the text: clear, readable highlights
  '.cm-searchMatch': { backgroundColor: 'rgba(250, 204, 21, 0.35)', borderRadius: '2px', outline: '1px solid rgba(202, 138, 4, 0.35)' },
  '.cm-searchMatch.cm-searchMatch-selected': { backgroundColor: 'rgba(249, 115, 22, 0.45)', outline: '1px solid rgba(234, 88, 12, 0.7)' },
})

// Use with searchKeymap (Ctrl+F / Cmd+F opens the bar)
export const findPanel = () => [search({ top: true, createPanel }), findTheme]
