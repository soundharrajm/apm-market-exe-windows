// A text field that colours {{variables}} like the URL bar: green when the
// variable has a value (environment first, then collection), red when it's
// missing or empty. The real <input> stays underneath (its text made
// transparent, caret visible) and a coloured copy is drawn on top, scrolled in
// step with it, with every character the same width so the caret lines up.
import { useRef, useLayoutEffect, useEffect } from 'react'
import { Box, Input } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { lookupVar } from '../utils/helpers.js'

const VAR_SPLIT = /(\{\{[^{}]+\}\})/g

export default function VarInput({ value, envVars, collectionVars, ...inputProps }) {
  const inputRef = useRef(null), layerRef = useRef(null)
  const text = value ?? ''
  const hasVars = (envVars || collectionVars) && text.includes('{{')

  const sync = () => { const i = inputRef.current, l = layerRef.current; if (i && l) l.style.transform = `translateX(${-i.scrollLeft}px)` }
  useLayoutEffect(sync)
  useEffect(() => {
    const i = inputRef.current
    if (!i || !hasVars) return
    const later = () => requestAnimationFrame(sync)
    const evs = ['scroll', 'keydown', 'keyup', 'input', 'select', 'click', 'mouseup', 'mousemove', 'focus', 'blur']
    evs.forEach(ev => i.addEventListener(ev, later))
    return () => evs.forEach(ev => i.removeEventListener(ev, later))
  }, [hasVars])

  // one layout always (switching layouts while typing "{{" would rebuild the
  // field and lose the cursor); only the coloured copy comes and goes
  const parts = hasVars ? text.split(VAR_SPLIT).filter(p => p !== '') : []
  const names = [...new Set(parts.filter(p => /^\{\{[^{}]+\}\}$/.test(p)).map(p => p.slice(2, -2).trim()))]
  const valueOf = (n) => lookupVar(n, envVars, collectionVars)
  const tip = names.map(n => { const v = valueOf(n); return `{{${n}}} = ${v == null || v === '' ? '(not set)' : String(v).length > 60 ? String(v).slice(0, 60) + '…' : v}` }).join('\n')

  return (
    <Box position="relative" flex={inputProps.flex} minW={0} title={tip || undefined}>
      <Input ref={inputRef} value={text} {...inputProps} flex={undefined} w="100%"
        {...(hasVars ? { color: 'transparent', sx: { caretColor: '#1a1a2e', '::selection': { color: 'transparent', background: 'rgba(124,106,247,0.25)' } } } : {})} />
      {hasVars && <Box position="absolute" top="1.5px" bottom="1.5px" left="1.5px" right="1.5px" px="calc(0.75rem - 1.5px)" overflow="hidden"
        pointerEvents="none" display="flex" alignItems="center" fontFamily={inputProps.fontFamily || C.mono} fontSize={inputProps.fontSize || '12px'}
        whiteSpace="pre" color="#1a1a2e" borderRadius="6px">
        <Box ref={layerRef} as="span" whiteSpace="pre" display="inline-block">
          {parts.map((p, i) => {
            const m = /^\{\{([^{}]+)\}\}$/.exec(p)
            if (!m) return <span key={i}>{p}</span>
            const v = valueOf(m[1].trim()), ok = v != null && v !== ''
            return (
              <Box key={i} as="span" color={ok ? '#15803d' : '#dc2626'} bg={ok ? 'rgba(22,163,74,0.10)' : 'rgba(220,38,38,0.08)'}
                boxShadow={`inset 0 0 0 1px ${ok ? 'rgba(22,163,74,0.32)' : 'rgba(220,38,38,0.32)'}`} borderRadius="3px" fontWeight={600}>{p}</Box>
            )
          })}
        </Box>
      </Box>}
    </Box>
  )
}
