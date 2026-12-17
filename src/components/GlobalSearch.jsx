import { useState, useRef, useEffect, useMemo, useDeferredValue, memo } from 'react'
import { Box, Flex, Input, InputGroup, InputLeftElement, InputRightElement, Text, Kbd } from '@chakra-ui/react'
import { MC } from '../constants.jsx'

// Concept A top-bar search: find a request by name or URL across every
// collection and open it. Ctrl/⌘ K focuses it; ↑ ↓ Enter pick; Esc closes.
export default memo(GlobalSearch)

const MAX = 40

function GlobalSearch({ collections, onOpen, compact = false }) {
  const [q, setQ] = useState('')
  const [open, setOpen] = useState(false)
  const [hi, setHi] = useState(0)
  const inputRef = useRef(null)
  const boxRef = useRef(null)

  useEffect(() => {
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        setOpen(true)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  useEffect(() => {
    if (!open) return
    const onDown = (e) => { if (boxRef.current && !boxRef.current.contains(e.target)) setOpen(false) }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  // typing stays instant: the list follows the deferred value, so with many
  // requests React draws the letter first and the results right after
  const dq = useDeferredValue(q)
  const results = useMemo(() => {
    const t = dq.trim().toLowerCase()
    if (!t) return []
    const out = []
    for (const c of collections || []) {
      for (const r of c.requests || []) {
        const name = String(r.name || '').toLowerCase()
        const url = String(r.url || '').toLowerCase()
        if (name.includes(t) || url.includes(t)) {
          out.push({ id: r.id, name: r.name || r.url || 'Untitled request', url: r.url || '', method: r.method || 'GET', col: c.name || 'Collection', starts: name.startsWith(t) })
          if (out.length >= MAX * 3) break
        }
      }
    }
    out.sort((a, b) => Number(b.starts) - Number(a.starts))
    return out.slice(0, MAX)
  }, [dq, collections])

  const pick = (r) => { if (!r) return; onOpen(r.id); setOpen(false); setQ(''); inputRef.current?.blur() }
  const onKeyDown = (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setHi(h => Math.min(results.length - 1, h + 1)) }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setHi(h => Math.max(0, h - 1)) }
    else if (e.key === 'Enter') { e.preventDefault(); pick(results[hi]) }
    else if (e.key === 'Escape') { setOpen(false); inputRef.current?.blur() }
  }

  return (
    <Box ref={boxRef} position="relative" flex={compact ? '1 1 140px' : '1 1 320px'} maxW="560px" minW={compact ? '120px' : '220px'}>
      <InputGroup size="sm">
        <InputLeftElement h="36px" pointerEvents="none" color="#8C91B5">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m20 20-3.5-3.5" /></svg>
        </InputLeftElement>
        <Input
          ref={inputRef} value={q} onChange={e => { setQ(e.target.value); setHi(0); setOpen(true) }} onFocus={() => setOpen(true)} onKeyDown={onKeyDown}
          placeholder={compact ? 'Search…' : 'Search requests by name or URL…'} aria-label="Search requests"
          h="36px" borderRadius="9px" bg="#1A1D33" borderColor="#2A2E4A" color="#E7E8F3" fontSize="13px"
          _placeholder={{ color: '#8C91B5' }} _hover={{ borderColor: '#3A3F66' }} _focusVisible={{ borderColor: '#7c6af7', boxShadow: '0 0 0 1px #7c6af7' }}
        />
        {!compact && (
          <InputRightElement h="36px" w="64px" pointerEvents="none">
            <Kbd fontSize="10px" bg="transparent" borderColor="#2A2E4A" color="#8C91B5">Ctrl K</Kbd>
          </InputRightElement>
        )}
      </InputGroup>

      {open && q.trim() && (
        <Box position="absolute" top="42px" left={0} right={0} zIndex={700} bg="#fff" borderRadius="10px" borderWidth="1px" borderColor="rgba(0,0,0,0.08)"
          boxShadow="0 18px 40px rgba(14,16,32,.25)" maxH="60vh" overflowY="auto" py={1} role="listbox" aria-label="Matching requests">
          {!results.length && <Text px={3.5} py={3} fontSize="12px" color="#64748b">No request matches “{q.trim()}”</Text>}
          {results.map((r, i) => {
            const mc = MC[r.method] || MC.GET
            return (
              <Flex key={r.id} as="button" type="button" role="option" aria-selected={i === hi} w="100%" textAlign="left" align="center" gap={2.5} px={3.5} py={2}
                bg={i === hi ? 'rgba(124,106,247,0.10)' : 'transparent'} onMouseEnter={() => setHi(i)} onClick={() => pick(r)}>
                <Text as="span" fontSize="10px" fontWeight={700} fontFamily="'JetBrains Mono', monospace" color={mc.text} minW="44px">{r.method}</Text>
                <Box flex={1} minW={0}>
                  <Text fontSize="13px" fontWeight={600} color="#1a1a2e" noOfLines={1}>{r.name}</Text>
                  <Text fontSize="11px" color="#64748b" noOfLines={1} fontFamily="'JetBrains Mono', monospace">{r.url}</Text>
                </Box>
                <Text fontSize="11px" color="#94a3b8" noOfLines={1} maxW="35%">{r.col}</Text>
              </Flex>
            )
          })}
        </Box>
      )}
    </Box>
  )
}
