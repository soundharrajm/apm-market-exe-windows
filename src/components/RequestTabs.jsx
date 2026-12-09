import { useState, useEffect, useRef, memo } from 'react'
import { Box, Flex, Text, IconButton } from '@chakra-ui/react'
import { C, MC } from '../constants.jsx'
import EditableText from './EditableText.jsx'

// Postman-style tab bar for open requests. App.jsx owns the list (and
// persists its order); this component displays it and reports actions.
//
// Tab position:
//   • drag a tab left/right to move it (a purple bar shows where it lands)
//   • right-click a tab: Move left / right / to start / to end,
//     Close, Close others, Close tabs to the right
//   • Ctrl/Cmd+Shift+PageUp / PageDown moves the active tab
//   • middle-click closes a tab
// Memoized: App passes stable props (memoized data + S() callbacks), so this
// only redraws when something it shows actually changes.
export default memo(RequestTabs)

function RequestTabs({ openTabIds, findReqById, activeId, onSelect, onClose, onNewRequest, onRename, onReorder, onCloseMany }) {
  const tabs = openTabIds.map(id => findReqById(id)).filter(Boolean)
  const ids = tabs.map(t => t.id)

  const [dragId, setDragIdState] = useState(null)
  const dragRef = useRef(null)                     // readable immediately in drag events
  const setDragId = (v) => { dragRef.current = v; setDragIdState(v) }
  const [dropAt, setDropAtState] = useState(null)  // insert BEFORE this index (ids.length = at end)
  const dropRef = useRef(null)                     // same value, readable immediately in onDrop
  const setDropAt = (v) => { dropRef.current = v; setDropAtState(v) }
  const [menu, setMenu] = useState(null)           // { id, x, y }
  const barRef = useRef(null)

  const move = (id, toIndex) => {
    if (!onReorder) return
    const from = ids.indexOf(id)
    if (from === -1) return
    const next = ids.filter(x => x !== id)
    const to = Math.max(0, Math.min(next.length, toIndex > from ? toIndex - 1 : toIndex))
    next.splice(to, 0, id)
    if (next.join() !== ids.join()) onReorder(next)
  }

  // keyboard: Ctrl/Cmd+Shift+PageUp/PageDown moves the active tab
  useEffect(() => {
    const onKey = (e) => {
      if (!(e.ctrlKey || e.metaKey) || !e.shiftKey || !activeId) return
      const i = ids.indexOf(activeId)
      if (i === -1) return
      if (e.key === 'PageUp')   { e.preventDefault(); move(activeId, i - 1) }
      if (e.key === 'PageDown') { e.preventDefault(); move(activeId, i + 2) }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  })

  // close the menu on any outside click / Escape / window blur
  useEffect(() => {
    if (!menu) return
    const close = () => setMenu(null)
    const onKey = (e) => { if (e.key === 'Escape') close() }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', onKey)
    window.addEventListener('blur', close)
    return () => { window.removeEventListener('mousedown', close); window.removeEventListener('keydown', onKey); window.removeEventListener('blur', close) }
  }, [menu])

  // keep the active tab scrolled into view (e.g. after moving it)
  useEffect(() => {
    const el = barRef.current?.querySelector(`[data-tab-id="${activeId}"]`)
    el?.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
  }, [activeId, openTabIds])

  if (!tabs.length) return null

  const menuItems = menu ? (() => {
    const i = ids.indexOf(menu.id)
    const right = ids.slice(i + 1)
    const others = ids.filter(x => x !== menu.id)
    return [
      { label: '← Move left', disabled: i === 0, run: () => move(menu.id, i - 1) },
      { label: 'Move right →', disabled: i === ids.length - 1, run: () => move(menu.id, i + 2) },
      { label: '⇤ Move to start', disabled: i === 0, run: () => move(menu.id, 0) },
      { label: 'Move to end ⇥', disabled: i === ids.length - 1, run: () => move(menu.id, ids.length) },
      null,
      { label: 'Close', run: () => onClose(menu.id) },
      { label: 'Close others', disabled: !others.length, run: () => onCloseMany?.(others) },
      { label: 'Close tabs to the right', disabled: !right.length, run: () => onCloseMany?.(right) },
    ]
  })() : []

  const indicatorAt = (index) => dragId && dropAt === index && ids[index] !== dragId && ids[index - 1] !== dragId

  return (
    <Flex
      ref={barRef}
      align="center" flexShrink={0} gap={1.5} py={0.5}
      overflowX="auto" overflowY="hidden"
      sx={{ '&::-webkit-scrollbar': { height: '4px' }, '&::-webkit-scrollbar-thumb': { background: 'rgba(0,0,0,0.15)' } }}
      onDragOver={e => { if (dragRef.current) e.preventDefault() }}
      onDrop={e => { e.preventDefault(); const id = dragRef.current; if (id && dropRef.current != null) move(id, dropRef.current); setDragId(null); setDropAt(null) }}
    >
      {tabs.map((req, index) => {
        const mc = MC[req.method] || MC.GET
        const active = req.id === activeId
        return (
          <Flex
            key={req.id}
            data-tab-id={req.id}
            draggable={!!onReorder}
            onDragStart={e => {
              setDragId(req.id)
              e.dataTransfer.effectAllowed = 'move'
              try { e.dataTransfer.setData('text/plain', req.name || req.url || req.id) } catch { /* ignore */ }
            }}
            onDragOver={e => {
              if (!dragRef.current) return
              e.preventDefault()
              const r = e.currentTarget.getBoundingClientRect()
              setDropAt(e.clientX < r.left + r.width / 2 ? index : index + 1)
            }}
            onDragEnd={() => { setTimeout(() => { setDragId(null); setDropAt(null) }, 0) }}
            onClick={() => onSelect(req.id)}
            onAuxClick={e => { if (e.button === 1) { e.preventDefault(); onClose(req.id) } }}
            onContextMenu={e => { e.preventDefault(); onSelect(req.id); setMenu({ id: req.id, x: e.clientX, y: e.clientY }) }}
            position="relative"
            align="center" gap={1.5} pl={3} pr={1.5} h="36px" flexShrink={0} cursor={dragId ? 'grabbing' : 'pointer'}
            maxW="200px" minW="120px" borderRadius="9px"
            opacity={dragId === req.id ? 0.45 : 1}
            borderWidth="1px" borderColor={active ? '#E3E5F0' : 'transparent'}
            bg={active ? '#fff' : 'transparent'} boxShadow={active ? '0 1px 2px rgba(20,22,40,.06)' : 'none'}
            _hover={{ bg: active ? '#fff' : 'rgba(20,22,40,0.04)' }}
            title="Drag to move · right-click for more"
          >
            {indicatorAt(index) && <Box position="absolute" left="-2px" top="4px" bottom="4px" w="3px" bg={C.pu} borderRadius="2px" zIndex={2} />}
            {index === tabs.length - 1 && indicatorAt(index + 1) && <Box position="absolute" right="-2px" top="4px" bottom="4px" w="3px" bg={C.pu} borderRadius="2px" zIndex={2} />}
            <Text as="span" fontSize="10px" fontWeight={700} color={mc.text} flexShrink={0} fontFamily={C.mono}>
              {req.method}
            </Text>
            <EditableText
              value={req.name || req.url}
              placeholder="Untitled"
              onSave={name => onRename?.(req.id, name)}
              title={`${req.name || req.url || 'Untitled'} — double-click to rename`}
              textProps={{ flex: 1, fontSize: '13px', fontWeight: active ? 600 : 500, color: active ? '#161828' : '#6B6F8C' }}
              inputProps={{ fontSize: '12px', h: '22px' }}
            />
            <IconButton
              aria-label="Close tab"
              icon={<span>✕</span>}
              onClick={e => { e.stopPropagation(); onClose(req.id) }}
              size="xs" w="16px" h="16px" minW="16px" variant="ghost" color="#cbd5e1"
              fontSize="10px" borderRadius="3px" flexShrink={0}
              _hover={{ bg: 'rgba(220,38,38,0.1)', color: C.red }}
            />
          </Flex>
        )
      })}
      <IconButton
        aria-label="New request tab"
        icon={<span>+</span>}
        onClick={onNewRequest}
        size="sm" w="34px" h="34px" flexShrink={0} variant="ghost" color="#6B6F8C" borderRadius="9px"
        fontSize="16px" mx={0.5}
        _hover={{ bg: 'rgba(124,106,247,0.08)', color: C.pu }}
      />

      {menu && (
        <Box
          position="fixed" left={`${Math.min(menu.x, window.innerWidth - 210)}px`} top={`${Math.min(menu.y, window.innerHeight - 260)}px`}
          zIndex={1500} bg="#fff" border={`1px solid ${C.border}`} borderRadius="8px" boxShadow="0 8px 30px rgba(0,0,0,0.15)"
          py={1} minW="200px" role="menu"
          onMouseDown={e => e.stopPropagation()}
        >
          {menuItems.map((it, k) => it === null
            ? <Box key={k} h="1px" bg={C.border} my={1} />
            : (
              <Box
                key={k} role="menuitem" aria-disabled={it.disabled || undefined}
                px={3} py={1.5} fontSize="12px" cursor={it.disabled ? 'default' : 'pointer'}
                color={it.disabled ? '#cbd5e1' : '#1a1a2e'}
                _hover={it.disabled ? undefined : { bg: 'rgba(124,106,247,0.08)', color: C.pu }}
                onClick={() => { if (it.disabled) return; it.run(); setMenu(null) }}
              >
                {it.label}
              </Box>
            ))}
        </Box>
      )}
    </Flex>
  )
}
