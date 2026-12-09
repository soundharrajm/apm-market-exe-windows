import { useState, useRef, useCallback, useEffect } from 'react'
import { Box } from '@chakra-ui/react'

// Request / response split.
//  - drag the handle (mouse, touch or pen), or focus it and use ↑/↓
//  - double-click the handle to reset to the default split
//  - the split is remembered between sessions
//  - both panes keep a usable minimum height (in px, not just %), so a short
//    window never squeezes the request editor down to a couple of lines
const KEY = 'apm_split_top_pct'
const DEFAULT_PCT = 60
const MIN_TOP_PX = 300
const MIN_BOTTOM_PX = 120

// maximizeBottom: the bottom pane fills everything; the top pane is only
// hidden (kept mounted), so the request editor comes back exactly as it was.
export default function ResizablePanes({ top, bottom, maximizeBottom = false }) {
  const [topPct, setTopPct] = useState(() => {
    const v = parseFloat(localStorage.getItem(KEY))
    return Number.isFinite(v) ? Math.min(Math.max(v, 15), 85) : DEFAULT_PCT
  })
  const [height, setHeight] = useState(0)
  const containerRef = useRef(null)
  const dragging = useRef(false)

  useEffect(() => { try { localStorage.setItem(KEY, String(Math.round(topPct * 10) / 10)) } catch { /* ignore */ } }, [topPct])
  useEffect(() => {
    const el = containerRef.current; if (!el) return
    const measure = () => setHeight(el.getBoundingClientRect().height)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure); ro.observe(el)
    return () => ro.disconnect()
  }, [])

  // clamp the percentage to the px minimums for the current height
  const clampPct = useCallback((pct, h) => {
    if (!h) return Math.min(Math.max(pct, 15), 85)
    const minPct = Math.min(85, (MIN_TOP_PX / h) * 100)
    const maxPct = Math.max(minPct, 100 - (MIN_BOTTOM_PX / h) * 100)
    return Math.min(Math.max(pct, minPct), maxPct)
  }, [])
  const effPct = clampPct(topPct, height)

  const onPointerDown = useCallback((e) => {
    e.preventDefault()
    dragging.current = true
    document.body.style.cursor = 'row-resize'
    document.body.style.userSelect = 'none'
    const onMove = (ev) => {
      if (!dragging.current || !containerRef.current) return
      const rect = containerRef.current.getBoundingClientRect()
      setTopPct(clampPct(((ev.clientY - rect.top) / rect.height) * 100, rect.height))
    }
    const onUp = () => {
      dragging.current = false
      document.body.style.cursor = ''
      document.body.style.userSelect = ''
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }, [clampPct])

  const onKeyDown = (e) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      e.preventDefault()
      const step = e.shiftKey ? 10 : 3
      setTopPct(p => clampPct(p + (e.key === 'ArrowDown' ? step : -step), height))
    }
  }

  return (
    <Box ref={containerRef} flex={1} display="flex" flexDirection="column" overflow="hidden" minH={0}>
      <Box height={`${effPct}%`} display={maximizeBottom ? 'none' : 'flex'} flexDirection="column" overflow="hidden" minH={0}
        bg="#fff" borderWidth="1px" borderColor="#E3E5F0" borderRadius="14px">
        {top}
      </Box>

      <Box
        role="separator" aria-orientation="horizontal" aria-label="Resize request and response panes"
        aria-valuenow={Math.round(effPct)} tabIndex={0}
        onPointerDown={onPointerDown} onKeyDown={onKeyDown} onDoubleClick={() => setTopPct(DEFAULT_PCT)}
        title="Drag to resize · double-click to reset"
        height="12px" flexShrink={0} cursor="row-resize" bg="transparent" borderRadius="6px" style={{ touchAction: 'none', display: maximizeBottom ? 'none' : undefined }}
        display="flex" alignItems="center" justifyContent="center"
        transition="background .15s" _hover={{ bg: 'rgba(124,106,247,0.15)' }} _focusVisible={{ bg: 'rgba(124,106,247,0.2)', outline: 'none' }}
      >
        <Box width="44px" height="4px" borderRadius="2px" bg="rgba(20,22,40,0.16)" />
      </Box>

      <Box flex={1} display="flex" flexDirection="column" overflow="hidden" minH={0}
        bg="#fff" borderWidth="1px" borderColor="#E3E5F0" borderRadius="14px">
        {bottom}
      </Box>
    </Box>
  )
}
