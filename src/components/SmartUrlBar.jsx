import { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { Box, Input, Button } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { lookupVar, isCurlCommand } from '../utils/helpers.js'

export default function SmartUrlBar({ value, onChange, onPasteUrl, onSend, envVars, collectionVars, onUpdateCollectionVar }) {
  const [popover, setPopover] = useState(null)
  const [popVal,  setPopVal]  = useState('')
  const inputRef = useRef(null)
  // The coloured layer over the text box must scroll sideways with it, or a
  // long URL can't be seen / edited past the box's width. It follows the
  // input's own scroll position after every change, key, click and scroll.
  const layerRef = useRef(null)
  const syncScroll = () => {
    const inp = inputRef.current, layer = layerRef.current
    if (inp && layer) layer.style.transform = `translateX(${-inp.scrollLeft}px)`
  }
  useLayoutEffect(syncScroll)   // after every render (value changed, chips redrawn)
  useEffect(() => {
    const inp = inputRef.current
    if (!inp) return
    const later = () => requestAnimationFrame(syncScroll)
    const evs = ['scroll', 'keydown', 'keyup', 'input', 'select', 'click', 'mouseup', 'mousemove', 'focus', 'blur']
    evs.forEach(ev => inp.addEventListener(ev, later))
    document.addEventListener('selectionchange', later)
    window.addEventListener('resize', later)
    return () => {
      evs.forEach(ev => inp.removeEventListener(ev, later))
      document.removeEventListener('selectionchange', later)
      window.removeEventListener('resize', later)
    }
  }, [])

  // {{base-url}}, {{api.key}} etc. -- same variable syntax the resolver accepts
  const VAR_RE = /\{\{\s*([^{}]+?)\s*\}\}/g
  const resolve = (name) => lookupVar(name, envVars, collectionVars) ?? ''   // env in use first
  const varNames = [...new Set([...(value || '').matchAll(VAR_RE)].map(m => m[1]))]

  const openPop = (name) => {
    setPopover(name)
    setPopVal(lookupVar(name, envVars, collectionVars) ?? '')
  }
  const savePop = () => {
    if (popover) onUpdateCollectionVar(popover, popVal)
    setPopover(null)
  }

  const handlePaste = (e) => {
    const text = e.clipboardData?.getData('text') || ''
    if (!text) return
    const trimmed = text.trimStart()
    const looksLikeCurlOrUrl = isCurlCommand(trimmed) || /^https?:\/\//.test(trimmed)
    if (!looksLikeCurlOrUrl) return // normal paste-into-selection, nothing special to do

    // Only reroute to onPasteUrl (which replaces the WHOLE bar) when the
    // paste would effectively replace everything anyway -- an empty input,
    // or the entire current value already selected. Previously this fired
    // unconditionally whenever the clipboard text merely started with
    // http(s)://, even when the user had only a small portion of an
    // existing longer URL selected and was pasting a short replacement
    // snippet for just that part -- e.getData('text') is the FULL
    // clipboard text regardless of selection, so onPasteUrl(text) would
    // discard everything outside the selection instead of respecting it,
    // which is exactly the "everything after the edited part disappears"
    // symptom this was causing.
    const el = inputRef.current
    const wholeValueSelected = el && el.selectionStart === 0 && el.selectionEnd === value.length
    const inputIsEmpty = value.length === 0

    if (wholeValueSelected || inputIsEmpty) {
      e.preventDefault()
      if (onPasteUrl) onPasteUrl(text)
    }
    // else: let the browser's default paste proceed, which correctly
    // replaces only the current selection (or inserts at the cursor),
    // leaving the rest of the existing value intact.
  }

  const handleChange = (e) => {
    const val = e.target.value
    // Only treat this as "user typed/pasted a whole new curl command" when
    // it's at the very START of the value -- val.indexOf('curl ') would
    // match ANYWHERE in the string, which risks the same bug as
    // handlePaste above: if an ordinary edit to an existing URL happened
    // to produce "curl " as a substring anywhere in the middle, this would
    // incorrectly discard everything before it and reroute to onPasteUrl,
    // rather than just continuing the normal edit.
    if (isCurlCommand(val) && /\s/.test(val.trimStart())) {
      if (onPasteUrl) onPasteUrl(val)
      return
    }
    onChange(val)
  }

  // Build overlay parts for coloring {{vars}} in URL bar
  const buildParts = () => {
    const parts = []
    let last = 0
    for (const m of (value || '').matchAll(VAR_RE)) {
      if (m.index > last) parts.push({ t: 'txt', v: value.slice(last, m.index) })
      parts.push({ t: 'var', name: m[1] })
      last = m.index + m[0].length
    }
    if (last < value.length) parts.push({ t: 'txt', v: value.slice(last) })
    return parts
  }

  const PADDING = '10px 14px'
  const FONT    = 13
  const FAMILY  = C.mono

  return (
    <Box flex={1} position="relative">

      {/* Real input — transparent text when vars present so overlay shows through */}
      <Input
        ref={inputRef}
        value={value}
        onChange={handleChange}
        onKeyDown={e => { if (e.key === 'Enter') onSend() }}
        onPaste={handlePaste}
        placeholder={varNames.length ? '' : "https://api.example.com/...  or paste cURL"}
        w="100%"
        bg="#fff"
        borderWidth="1.5px"
        borderColor={C.border}
        borderRadius="8px"
        padding={PADDING}
        fontSize={`${FONT}px`}
        fontFamily={FAMILY}
        color={varNames.length ? 'transparent' : '#1a1a2e'}
        sx={{ caretColor: '#1a1a2e' }}
        position="relative"
        zIndex={2}
      />

      {/* Color overlay — sits on top visually, pointer-events only on var spans */}
      {varNames.length > 0 && (
        <Box
          position="absolute"
          top="1.5px" left="1.5px" right="1.5px" bottom="1.5px"
          padding={PADDING}
          fontSize={`${FONT}px`}
          fontFamily={FAMILY}
          display="flex"
          alignItems="center"
          pointerEvents="none"
          zIndex={3}
          overflow="hidden"
          whiteSpace="pre"
          borderRadius="7px"
        >
          {/* clip to the text area (like the input), and move with its scroll */}
          <Box flex={1} minW={0} overflow="hidden" h="100%" display="flex" alignItems="center">
          <Box ref={layerRef} as="span" whiteSpace="pre" display="inline-block" willChange="transform">
          {buildParts().map((p, i) => {
            if (p.t === 'txt') return (
              <Box as="span" key={i} color="#1a1a2e" whiteSpace="pre">{p.v}</Box>
            )
            const resolved = resolve(p.name)
            return (
              <Box as="span" key={i}
                onClick={() => openPop(p.name)}
                title={resolved ? `= ${resolved}` : 'Click to set value'}
                pointerEvents="all"
                cursor="pointer"
                color={resolved ? C.green : C.red}
                bg={resolved ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.07)'}
                boxShadow={`inset 0 0 0 1px ${resolved ? 'rgba(22,163,74,0.30)' : 'rgba(220,38,38,0.28)'}`}
                borderRadius="3px"
                fontWeight={600}
                fontSize={`${FONT}px`}
                whiteSpace="pre"
              >
                {'{{' + p.name + '}}'}
              </Box>
            )
          })}
          </Box>
          </Box>
        </Box>
      )}

      {/* Var edit popover */}
      {popover && (
        <Box position="absolute" top="calc(100% + 6px)" left={0} zIndex={300} bg="#fff" borderWidth="1.5px" borderColor={C.border} borderRadius="10px" p={3.5} w="280px" boxShadow="0 8px 32px rgba(0,0,0,0.15)">
          <Box display="flex" alignItems="center" justifyContent="space-between" mb={2.5}>
            <Box as="span" fontSize="12px" fontWeight={700} color={C.pu} fontFamily={C.mono}>{'{{' + popover + '}}'}</Box>
            <Button onClick={() => setPopover(null)} variant="ghost" size="xs" color="#94a3b8" fontSize="14px">✕</Button>
          </Box>
          <Input
            autoFocus
            value={popVal}
            onChange={e => setPopVal(e.target.value)}
            onKeyDown={e => { if (e.key === 'Enter') savePop(); if (e.key === 'Escape') setPopover(null) }}
            placeholder={`Value for ${popover}`}
            w="100%" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border} borderRadius="7px" fontSize="13px" color="#1a1a2e" fontFamily={C.mono} mb={2}
          />
          <Box display="flex" gap={1.5}>
            <Button onClick={savePop} flex={1} size="sm" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }}>Save</Button>
            <Button onClick={() => setPopover(null)} size="sm" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal">Cancel</Button>
          </Box>
        </Box>
      )}
    </Box>
  )
}
