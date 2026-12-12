import { useState, useRef, useEffect, useCallback, memo } from 'react'
import {
  Box, Flex, Text, Input, IconButton, Button, Collapse, Tooltip, Menu, MenuButton, MenuList, MenuItem, MenuDivider,
  AlertDialog, AlertDialogOverlay, AlertDialogContent, AlertDialogHeader, AlertDialogBody, AlertDialogFooter,
} from '@chakra-ui/react'
import { C, MC } from '../constants.jsx'
import { unlinkedPostmanFiles } from '../utils/helpers.js'
import EditableText from './EditableText.jsx'

// Concept A: dark sidebar. Floating menus / dialogs stay light.
const SB = {
  bg: '#13152A', raised: '#1A1D33', text: '#E7E8F3', text2: '#B3B7D6', muted: '#8C91B5', faint: '#5E6390',
  border: '#23264A', hover: 'rgba(255,255,255,0.045)', active: 'rgba(124,106,247,0.24)',
  green: '#34D399', red: '#F87171', accent: '#B4A8FF',
}
// method label colours readable on the dark background
const DARK_METHOD = { GET: '#4ADE80', POST: '#C4B5FD', PUT: '#FBBF24', PATCH: '#93C5FD', DELETE: '#FCA5A5', HEAD: '#CBD5E1', OPTIONS: '#F9A8D4' }
// small icon button on a dark row
const darkIcon = { size: 'xs', variant: 'ghost', color: SB.muted, _hover: { color: '#fff', bg: 'rgba(255,255,255,0.08)' } }

// Memoized: App passes stable props (memoized data + S() callbacks), so this
// only redraws when something it shows actually changes.
export default memo(Sidebar)

// smooth open / close of a collection's or folder's contents (module level,
// so it isn't a new component on every render)
const EXPAND_TRANSITION = { enter: { duration: 0.18 }, exit: { duration: 0.15 } }
function ExpandBox({ open, children }) {
  return (
    <Collapse in={!!open} animateOpacity unmountOnExit transition={EXPAND_TRANSITION}>
      {children}
    </Collapse>
  )
}

function Sidebar({
  collections, allCollections, activeId, activeEnv, envs,
  onSelect, onNew, onNewCollection, onDeleteRequest,
  onRenameCollection, onDeleteCollection, onAssignEnv,
  onImport, onRun, onExport,
  onNewFolder, onRenameFolder, onDeleteFolder,
  onLinkFiles,   // (colId, FileList) -> links Postman-relative file paths to real files
  // Variable sets (saved separately from environments): each collection can
  // pick which set's values to use from the "Variable Set" button under its name.
  varSets, onAssignVarSet, onManageVarSets, onEditCollectionVars,
  onHide,   // hide this panel (App shows a handle to open it again)
  // Inline renames (double-click a name). renamingReqId = a just-created
  // request whose name should open in edit mode straight away.
  onRenameRequest, onRenameEnv, onRenameVarSet, renamingReqId, onRenamingDone,
  onMoveRequest,   // (colId, reqId, { targetId, pos: 'before'|'after', folderId }) -- drag to reorder
  onMoveCollection, // (colId, targetColId, 'before'|'after') -- drag a collection row to reorder
  width = 240,   // px -- App owns it (drag the sidebar's right edge)
}) {
  const [exp,        setExp]        = useState(() => { const e = {}; collections.forEach(c => { e[c.id] = true }); return e })
  const [editCol,    setEditCol]    = useState(null)
  const [colName,    setColName]    = useState('')
  const [editFolder, setEditFolder] = useState(null)
  const [folderName, setFolderName] = useState('')
  const [ctxMenu,    setCtxMenu]    = useState(null)   // { colId, x, y }
  const [urlTip,     setUrlTip]     = useState(null)   // { text, x, y }
  // { type: 'request'|'collection', colId, reqId?, name } -- set instead
  // of deleting immediately, so both delete paths (request row's ✕,
  // collection row's 🗑) go through one confirmation step first. Folder
  // deletion deliberately does NOT go through this -- deleting a folder
  // ungroups its contents up one level rather than destroying anything
  // (see onDeleteFolder in App.jsx), so it isn't the same kind of
  // irreversible action a request or collection deletion is.
  const [confirmDelete, setConfirmDelete] = useState(null)
  const ctxRef = useRef(null)
  const cancelRef = useRef(null)
  // Hidden folder picker for "📎 Link files" -- webkitdirectory returns every
  // file under the chosen folder with its relative path + (Electron) real path.
  const linkInputRef = useRef(null)
  const linkColRef   = useRef(null)
  const pickLinkFolder = (colId) => { linkColRef.current = colId; linkInputRef.current?.click() }

  const toggle = (id) => setExp(e => ({ ...e, [id]: !e[id] }))
  // ⊞ / ⊟ in the header: expand or collapse every collection shown at once
  // (folders inside keep their own open / closed state)
  const anyOpen = collections.some(c => exp[c.id])
  const setAllOpen = (open) => setExp(e => { const n = { ...e }; collections.forEach(c => { n[c.id] = open }); return n })

  // Auto-expand collections that appear after mount (import, new
  // collection) -- `exp` is only seeded once, so without this a freshly
  // imported collection showed up collapsed with its requests hidden.
  const seenCols = useRef(new Set(collections.map(c => c.id)))
  useEffect(() => {
    const fresh = collections.filter(c => !seenCols.current.has(c.id))
    if (!fresh.length) return
    fresh.forEach(c => seenCols.current.add(c.id))
    setExp(e => { const n = { ...e }; fresh.forEach(c => { n[c.id] = true }); return n })
  }, [collections])

  // Close context menu on outside click
  useEffect(() => {
    if (!ctxMenu) return
    const handler = (e) => { if (ctxRef.current && !ctxRef.current.contains(e.target)) setCtxMenu(null) }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [ctxMenu])

  const envName = (envId) => envs.find(e => e.id === envId)?.name || null

  // Shared between top-level requests and requests nested inside a
  // folder -- previously this markup only ever existed once, inline,
  // since there was nowhere else it needed to render from.
  // Rows are a memoized component (RequestRow below): typing in a request
  // redraws only that request's row, and hovering (which updates the URL
  // tooltip) redraws none -- before, every row of every open collection
  // redrew on each keystroke, which is what made big workspaces laggy.
  // ── Drag to reorder requests inside a collection ──
  // Drop on a request: goes above / below it (top / bottom half of the row),
  // into that request's folder. Drop on a folder: moves into it (at the end).
  // Drop on the collection's own row: back to the top level. Only within the
  // same collection.
  const dragRef = useRef(null)                    // { colId, reqId }
  const [draggingId, setDraggingId] = useState(null)  // request or 'col:<id>' being dragged (for its look)
  const colDragRef = useRef(null)                 // id of a collection being dragged
  const [dropHint, setDropHint] = useState(null)  // { id, pos: 'before'|'after'|'into' }
  const hintRef = useRef(null)
  const setHint = (h) => {
    const cur = hintRef.current
    if (cur?.id === h?.id && cur?.pos === h?.pos) return
    hintRef.current = h; setDropHint(h)
  }
  const dragEnd = useCallback(() => { dragRef.current = null; colDragRef.current = null; hintRef.current = null; setDropHint(null); setDraggingId(null) }, [])
  const reqDragStart = useCallback((colId, reqId, e) => {
    dragRef.current = { colId, reqId }; colDragRef.current = null
    setTimeout(() => setDraggingId(reqId), 0)   // after the drag picture is taken
    e.dataTransfer.effectAllowed = 'move'
    try { e.dataTransfer.setData('text/plain', reqId) } catch { /* ignore */ }
    setUrlTip(null)
  }, [])
  const dropRef = useRef(null)
  dropRef.current = {
    overReq: (colId, req, e) => {
      const d = dragRef.current
      if (!d || d.colId !== colId) return
      e.preventDefault(); e.dataTransfer.dropEffect = 'move'
      if (d.reqId === req.id) { setHint(null); return }
      const box = e.currentTarget.getBoundingClientRect()
      setHint({ id: req.id, pos: e.clientY < box.top + box.height / 2 ? 'before' : 'after' })
    },
    dropReq: (colId, req, e) => {
      const d = dragRef.current, h = hintRef.current
      if (d && d.colId === colId && h && h.id === req.id && d.reqId !== req.id) {
        e.preventDefault()
        onMoveRequest?.(colId, d.reqId, { targetId: req.id, pos: h.pos, folderId: req.folderId || null })
      }
      dragEnd()
    },
    // folder row, or the collection row (folderId null = top level)
    overGroup: (colId, groupId, e) => {
      const d = dragRef.current
      if (!d || d.colId !== colId) return
      e.preventDefault(); e.dataTransfer.dropEffect = 'move'
      setHint({ id: groupId, pos: 'into' })
    },
    dropGroup: (colId, folderId, groupId, e) => {
      const d = dragRef.current
      if (d && d.colId === colId) { e.preventDefault(); onMoveRequest?.(colId, d.reqId, { targetId: null, pos: 'into', folderId }) }
      dragEnd()
    },
  }
  const onReqDragOver = useCallback((colId, req, e) => dropRef.current.overReq(colId, req, e), [])
  const onReqDrop     = useCallback((colId, req, e) => dropRef.current.dropReq(colId, req, e), [])
  // Collection rows: drag one onto another to reorder the collections (top /
  // bottom half = above / below). A request dragged onto a collection row
  // still moves to that collection's top level (groupDnD).
  const colDnD = (col) => {
    if (!onMoveCollection) return groupDnD(col.id, null, 'c:' + col.id)
    const req = groupDnD(col.id, null, 'c:' + col.id)
    const hint = dropHint?.id === 'col:' + col.id ? dropHint.pos : null
    return {
      ...req,
      draggable: editCol !== col.id,
      onDragStart: e => {
        if (editCol === col.id || e.target.closest?.('input, button')) { e.preventDefault(); return }
        colDragRef.current = col.id; dragRef.current = null
        e.dataTransfer.effectAllowed = 'move'
        setDragLabel(e, col.name || 'Collection', `${col.requests?.length || 0} req`)
        setTimeout(() => setDraggingId('col:' + col.id), 0)
        try { e.dataTransfer.setData('text/plain', col.id) } catch { /* ignore */ }
      },
      onDragEnd: () => { colDragRef.current = null; dragEnd() },
      onDragOver: e => {
        const d = colDragRef.current
        if (!d) return req.onDragOver?.(e)
        e.preventDefault(); e.dataTransfer.dropEffect = 'move'
        if (d === col.id) { setHint(null); return }
        const box = e.currentTarget.getBoundingClientRect()
        setHint({ id: 'col:' + col.id, pos: e.clientY < box.top + box.height / 2 ? 'before' : 'after' })
      },
      onDrop: e => {
        const d = colDragRef.current
        if (!d) return req.onDrop?.(e)
        e.preventDefault()
        const h = hintRef.current
        if (d !== col.id && h?.id === 'col:' + col.id) onMoveCollection(d, col.id, h.pos)
        colDragRef.current = null; dragEnd()
      },
      ...(hint ? { boxShadow: dropLine(hint) } : {}),
      ...(draggingId === 'col:' + col.id ? { opacity: 0.6, bg: 'rgba(169,159,251,0.14)', outline: `1.5px dashed ${DRAG_PU}`, outlineOffset: '-2px' } : {}),
      cursor: 'grab',
    }
  }
  const groupDnD = (colId, folderId, groupId) => onMoveRequest ? ({
    onDragOver: e => dropRef.current.overGroup(colId, groupId, e),
    onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget) && hintRef.current?.id === groupId) setHint(null) },
    onDrop: e => dropRef.current.dropGroup(colId, folderId, groupId, e),
    ...(dropHint?.id === groupId && dropHint.pos === 'into' ? { bg: 'rgba(45,212,191,0.16)', boxShadow: `inset 0 0 0 1.5px ${DROP_MINT}` } : {}),
  }) : {}

  const askDeleteRequest = useCallback((colId, req) => setConfirmDelete({ type: 'request', colId, reqId: req.id, name: req.name || req.url || 'this request' }), [])
  const renderRequestRow = (col, req, indent) => (
    <RequestRow
      key={req.id} colId={col.id} req={req} indent={indent}
      active={activeId === req.id} renaming={renamingReqId === req.id}
      onSelect={onSelect} onHover={setUrlTip} onAskDelete={askDeleteRequest}
      onRename={onRenameRequest} onRenamingDone={onRenamingDone}
      canDrag={!!onMoveRequest}
      dropPos={dropHint?.id === req.id && dropHint.pos !== 'into' ? dropHint.pos : null}
      isDragging={draggingId === req.id}
      onDragStartRow={reqDragStart} onDragOverRow={onReqDragOver} onDropRow={onReqDrop} onDragEndRow={dragEnd}
    />
  )

  // Very long lists are drawn in batches ("Show N more"), so a collection
  // with thousands of requests opens instantly. The active request is
  // always included so it's never hidden behind the button.
  const [shown, setShown] = useState({})   // container id → rows shown
  const BATCH = 150
  const renderRequestList = (containerId, col, reqs, indent) => {
    const limit = shown[containerId] || BATCH
    const visible = reqs.length > limit ? reqs.slice(0, limit) : reqs
    const activeHidden = reqs.length > limit && !visible.some(r => r.id === activeId) ? reqs.find(r => r.id === activeId) : null
    return (
      <>
        {visible.map(req => renderRequestRow(col, req, indent))}
        {activeHidden && renderRequestRow(col, activeHidden, indent)}
        {reqs.length > limit && (
          <Flex pl={indent} pr={2.5} py={1.5}>
            <Button size="xs" variant="ghost" color={SB.accent} fontWeight={600} fontSize="11px" _hover={{ bg: SB.hover }}
              onClick={() => setShown(m => ({ ...m, [containerId]: limit + 500 }))}
              title="Show more requests in this list">
              Show {Math.min(500, reqs.length - limit).toLocaleString()} more ({(reqs.length - limit).toLocaleString()} hidden)
            </Button>
          </Flex>
        )}
      </>
    )
  }

  // Variable-set picker: a small ▾ arrow beside the collection's actions
  // Green = a set is chosen (hover for its name), red = none chosen.
  const renderVarSetMenu = (col) => {
    const set = varSets.find(v => v.id === col.varSetId)
    return (
      <Menu isLazy placement="bottom-end">
        <MenuButton
          as={IconButton} size="xs" w="20px" h="20px" minW="20px" variant="ghost"
          aria-label={`Environment variables for ${col.name}`}
          title={set ? `Environment variables: ${set.name} — click to change` : 'Environment variables: none — click to choose (optional)'}
          icon={<Box as="span" fontSize="11px" lineHeight={1}>▾</Box>}
          color={set ? SB.green : SB.red}
          _hover={{ bg: set ? 'rgba(52,211,153,0.14)' : 'rgba(248,113,113,0.14)' }}
        />
        <MenuList zIndex={500} minW="220px" py={1} fontSize="12px" color="#1a1a2e" boxShadow="0 8px 30px rgba(0,0,0,0.15)">
          <Text px={3} pt={1} pb={1.5} fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".05em">
            Environment variables for this collection
          </Text>
          <MenuItem onClick={() => onAssignVarSet(col.id, null)} fontSize="12px" py={1.5}>
            <Box w="16px" color={C.green}>{!set ? '●' : ''}</Box>
            <Text fontStyle="italic" color="#64748b">None — collection variables only</Text>
          </MenuItem>
          {varSets.length > 0 && <MenuDivider my={1} />}
          <Box maxH="260px" overflowY="auto">
            {varSets.map(v => (
              <MenuItem key={v.id} onClick={() => onAssignVarSet(col.id, v.id)} fontSize="12px" py={1.5}>
                <Box w="16px" color={C.green} flexShrink={0}>{col.varSetId === v.id ? '●' : ''}</Box>
                <Box flex={1} minW={0}>
                  <Text fontWeight={col.varSetId === v.id ? 700 : 500} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{v.name}</Text>
                  <Text fontSize="10px" color="#94a3b8">{(v.vars || []).filter(x => x.key).length} variables</Text>
                </Box>
              </MenuItem>
            ))}
          </Box>
          {onManageVarSets && (
            <>
              <MenuDivider my={1} />
              <MenuItem onClick={() => onManageVarSets(col.varSetId)} fontSize="12px" py={1.5} color="#64748b">
                Manage environment variables…
              </MenuItem>
            </>
          )}
        </MenuList>
      </Menu>
    )
  }

  // Folders are a flat list (id, name, parentId) -- see
  // importPostmanCollection() in helpers.js for why -- so rendering the
  // actual tree means filtering that list by parentId at each level,
  // recursing into child folders, then showing whichever requests point
  // at THIS folder's id via their own folderId. depth drives indent so
  // nesting is visually obvious without needing connector lines.
  // A click anywhere on a collection / folder row expands or collapses it --
  // except on its buttons, the ▾ menu, or a rename box. The 2nd click of a
  // double-click (rename) is ignored, so the row doesn't flip back.
  const rowToggle = (id) => (e) => {
    if (e.detail > 1) return
    if (e.target.closest?.('button, input, textarea, select, a, [role="menu"], [role="menuitem"], [role="menuitemradio"]')) return
    toggle(id)
  }

  const renderFolder = (col, folder, depth) => {
    const childFolders  = (col.folders || []).filter(f => f.parentId === folder.id)
    const childRequests = col.requests.filter(r => r.folderId === folder.id)
    const indentBase = 12 + depth * 14

    return (
      <Box key={folder.id}>
        <Flex
          align="center" py={1.5} pl={`${indentBase}px`} pr={2.5} cursor="pointer" role="group"
          onClick={rowToggle(folder.id)} _hover={{ bg: SB.hover }} transition="background .12s"
          onDoubleClick={() => { setEditFolder(folder.id); setFolderName(folder.name) }}
          {...groupDnD(col.id, folder.id, 'f:' + folder.id)}
        >
          <Box as="span" fontSize="10px" color={SB.muted} mr={1.5}
            transform={exp[folder.id] ? 'rotate(90deg)' : ''} display="inline-block" transition="transform .18s ease">▶</Box>
          <Text as="span" fontSize="12px" mr={1}>📁</Text>

          {editFolder === folder.id
            ? <Input autoFocus value={folderName}
                onChange={e => setFolderName(e.target.value)}
                onBlur={() => { onRenameFolder(col.id, folder.id, folderName); setEditFolder(null) }}
                onKeyDown={e => { if (e.key === 'Enter') { onRenameFolder(col.id, folder.id, folderName); setEditFolder(null) } if (e.key === 'Escape') setEditFolder(null) }}
                flex={1} size="xs" bg="rgba(124,106,247,0.16)" borderWidth="1.5px" borderColor={C.pu} borderRadius="4px" fontSize="12px" color={SB.text} />
            : <Text flex={1} fontSize="12px" fontWeight={600} color={SB.text2} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{folder.name}</Text>
          }

          {/* folder actions show on hover (or keyboard focus) */}
          <Flex gap={0.5} flexShrink={0} opacity={0} _groupHover={{ opacity: 1 }} _focusWithin={{ opacity: 1 }} transition="opacity .12s">
            <IconButton aria-label="Add request" title="Add request in this folder" icon={<span>+</span>} onClick={() => onNew(col.id, folder.id)}
              {...darkIcon} w="20px" h="20px" minW="20px" fontSize="13px" />
            <IconButton aria-label="Add subfolder" title="Add subfolder" icon={<span>📁+</span>} onClick={() => onNewFolder(col.id, folder.id)}
              {...darkIcon} w="20px" h="20px" minW="20px" fontSize="9px" />
            <IconButton aria-label="Delete folder" title="Delete folder (moves its contents up one level)" icon={<span>🗑</span>} onClick={() => onDeleteFolder(col.id, folder.id)}
              {...darkIcon} w="20px" h="20px" minW="20px" fontSize="10px" />
          </Flex>
        </Flex>

        <ExpandBox open={exp[folder.id]}>
          {childFolders.map(f => renderFolder(col, f, depth + 1))}
          {renderRequestList(folder.id, col, childRequests, `${indentBase + 14}px`)}
        </ExpandBox>
      </Box>
    )
  }

  return (
    <Box w={`${width}px`} flexShrink={0} bg={SB.bg} color={SB.text} borderRight={`1px solid ${SB.border}`} display="flex" flexDirection="column" overflow="hidden" position="relative">

      {/* Header */}
      <Flex px={3} py={2.5} borderBottom={`1px solid ${SB.border}`} align="center" justify="space-between">
        <Text as="div" display="flex" alignItems="center" minW={0} fontSize="11px" fontWeight={700} color={SB.muted} letterSpacing="0.08em" textTransform="uppercase">
          Collections
          {/* the environment in use is shown (and renamed) in the top bar's Environment menu */}
        </Text>
        <Flex gap={1}>
          {collections.length > 0 && (
            <Tooltip label={anyOpen ? 'Collapse all collections' : 'Expand all collections'} hasArrow openDelay={300} fontSize="11px">
              <IconButton aria-label={anyOpen ? 'Collapse all collections' : 'Expand all collections'}
                icon={<Box as="span" fontSize="14px" lineHeight={1}>{anyOpen ? '⊟' : '⊞'}</Box>}
                onClick={() => setAllOpen(!anyOpen)}
                size="xs" w="26px" h="26px" borderRadius="7px" variant="outline" borderColor={SB.border} bg="transparent" color={SB.muted}
                _hover={{ color: '#fff', borderColor: SB.muted }} />
            </Tooltip>
          )}
          <IconButton aria-label="Import Postman JSON" title="Import Postman JSON" icon={<span>↑</span>} onClick={onImport}
            size="xs" w="26px" h="26px" borderRadius="7px" borderWidth="1px" borderColor={SB.border} bg="transparent" color={SB.muted} _hover={{ color: '#fff', borderColor: SB.muted }} />
          <IconButton aria-label="New collection" title="New collection" icon={<span>+</span>} onClick={onNewCollection}
            size="xs" w="26px" h="26px" borderRadius="7px" borderWidth="1px" borderColor={SB.border} bg="transparent" color={SB.muted} fontSize="16px" _hover={{ color: '#fff', borderColor: SB.muted }} />
          {onHide && (
            <Tooltip label="Hide panel (Ctrl+B)" hasArrow openDelay={300} fontSize="11px">
              <IconButton aria-label="Hide collections panel" onClick={onHide}
                icon={<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m18 6-6 6 6 6M11 6l-6 6 6 6" /></svg>}
                size="xs" w="26px" h="26px" borderRadius="7px" variant="ghost" color={SB.muted} _hover={{ color: '#fff', bg: 'rgba(255,255,255,0.08)' }} />
            </Tooltip>
          )}
        </Flex>
      </Flex>

      {/* List */}
      <Box flex={1} overflowY="auto">
        {collections.length === 0 && (
          <Box p={5} fontSize="12px" color={SB.muted} textAlign="center">
            <Box fontSize="28px" mb={2}>📁</Box>
            {activeEnv
              ? <span>No collections in this environment.<br/><Box as="button" color={SB.accent} onClick={onNewCollection}>+ Add one</Box></span>
              : 'No collections yet'}
          </Box>
        )}

        {collections.map(col => (
          <Box key={col.id}>
            {/* Collection row */}
            <Box borderBottom={`1px solid ${SB.border}`}>
            <Flex
              align="center" px={2.5} py={2} pl={3} cursor="pointer" role="group" minH="38px"
              onClick={rowToggle(col.id)} _hover={{ bg: SB.hover }} transition="background .12s"
              onDoubleClick={() => { setEditCol(col.id); setColName(col.name) }}
              {...colDnD(col)}
              onContextMenu={e => { e.preventDefault(); if (onAssignEnv) setCtxMenu({ colId: col.id, x: e.clientX, y: e.clientY }) }}
            >
              <Box as="span" fontSize="10px" color={SB.muted} mr={1.5}
                transform={exp[col.id] ? 'rotate(90deg)' : ''} display="inline-block" transition="transform .18s ease">▶</Box>

              {editCol === col.id
                ? <Input autoFocus value={colName}
                    onChange={e => setColName(e.target.value)}
                    onBlur={() => { onRenameCollection(col.id, colName); setEditCol(null) }}
                    onKeyDown={e => { if (e.key === 'Enter') { onRenameCollection(col.id, colName); setEditCol(null) } if (e.key === 'Escape') setEditCol(null) }}
                    flex={1} size="xs" bg="rgba(124,106,247,0.16)" borderWidth="1.5px" borderColor={C.pu} borderRadius="4px" fontSize="12px" color={SB.text} />
                : (
                  <Box flex={1} overflow="hidden">
                    <Text fontSize="13px" fontWeight={600} color={SB.text} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{col.name}</Text>
                    {/* env name only in the "All" view -- inside an env it's implied */}
                    {onAssignEnv && col.envId && !activeEnv && envName(col.envId) && (
                      <EditableText
                        value={envName(col.envId)}
                        onSave={name => onRenameEnv?.(col.envId, name)}
                        title="Double-click to rename this environment"
                        textProps={{ fontSize: '10px', color: SB.accent, mt: '1px', cursor: 'text' }}
                        inputProps={{ fontSize: '11px', h: '20px', color: '#fff', bg: 'rgba(124,106,247,0.22)' }}
                      />
                    )}
                    {/* the chosen variable set is no longer written under the name --
                        the ▾ arrow on the right is green (set chosen) or red (none);
                        hover it to see the set's name */}
                  </Box>
                )
              }

              <Flex gap={0.5} flexShrink={0}>
                {varSets && onAssignVarSet && renderVarSetMenu(col)}
                {onLinkFiles && unlinkedPostmanFiles(col).length > 0 && (
                  <IconButton aria-label="Link files"
                    title={`Link ${unlinkedPostmanFiles(col).length} Postman file(s): pick the folder that contains\n${unlinkedPostmanFiles(col).join('\n')}`}
                    icon={<span>📎</span>} onClick={() => pickLinkFolder(col.id)}
                    size="xs" w="20px" h="20px" variant="ghost" color={C.amber} fontSize="11px" />
                )}
                {/* Run, + Request and ⋯ show on hover / focus; everything else is in ⋯ */}
                <Flex gap={0.5} opacity={0} _groupHover={{ opacity: 1 }} _focusWithin={{ opacity: 1 }} transition="opacity .12s">
                  <IconButton aria-label="Run" title="Run whole collection" icon={<span>▶</span>} onClick={() => onRun(col.id)}
                    {...darkIcon} color={SB.green} w="22px" h="22px" minW="22px" fontSize="11px" />
                  <IconButton aria-label="Add request" title="Add request" icon={<span>+</span>} onClick={() => onNew(col.id)}
                    {...darkIcon} w="22px" h="22px" minW="22px" fontSize="15px" />
                  <Menu isLazy placement="bottom-end">
                    <MenuButton as={IconButton} aria-label="More actions" title="More actions" icon={<span>⋯</span>}
                      {...darkIcon} w="22px" h="22px" minW="22px" fontSize="14px" />
                    <MenuList zIndex={500} minW="220px" py={1} fontSize="12px" color="#1a1a2e" boxShadow="0 8px 30px rgba(0,0,0,0.18)">
                      <MenuItem fontSize="12px" onClick={() => onRun(col.id)}><Box w="20px" color={C.green}>▶</Box>Run collection</MenuItem>
                      <MenuItem fontSize="12px" onClick={() => onNew(col.id)}><Box w="20px">+</Box>New request</MenuItem>
                      <MenuItem fontSize="12px" onClick={() => onNewFolder(col.id, null)}><Box w="20px">📁</Box>New folder</MenuItem>
                      {onManageVarSets && (
                        <>
                          <MenuDivider my={1} />
                          <MenuItem fontSize="12px" onClick={() => onManageVarSets(col.varSetId)}><Box w="20px">{'{ }'}</Box>Environment variables…</MenuItem>
                        </>
                      )}
                      {onEditCollectionVars && (
                        <MenuItem fontSize="12px" onClick={() => onEditCollectionVars(col.id)}>
                          <Box w="20px">◇</Box>Collection variables…
                          <Text as="span" ml="auto" pl={3} fontSize="10px" color="#94a3b8">{Object.keys(col.vars || {}).length || ''}</Text>
                        </MenuItem>
                      )}
                      <MenuDivider my={1} />
                      <MenuItem fontSize="12px" onClick={onImport}><Box w="20px">↑</Box>Import Postman JSON</MenuItem>
                      {onLinkFiles && <MenuItem fontSize="12px" onClick={() => pickLinkFolder(col.id)}><Box w="20px">📎</Box>Link Postman files</MenuItem>}
                      <MenuItem fontSize="12px" onClick={() => onExport(col)}><Box w="20px">↓</Box>Export</MenuItem>
                      <MenuItem fontSize="12px" onClick={() => { setEditCol(col.id); setColName(col.name) }}><Box w="20px">✎</Box>Rename</MenuItem>
                      <MenuItem fontSize="12px" color={C.red} onClick={() => setConfirmDelete({ type: 'collection', colId: col.id, name: col.name || 'Untitled Collection' })}><Box w="20px">🗑</Box>Delete</MenuItem>
                    </MenuList>
                  </Menu>
                </Flex>
              </Flex>
            </Flex>

            </Box>

            {/* Folders + requests */}
            <ExpandBox open={exp[col.id]}>
              {(col.folders || []).filter(f => f.parentId === null).map(f => renderFolder(col, f, 0))}
              {renderRequestList(col.id, col, col.requests.filter(req => !req.folderId), '26px')}
            </ExpandBox>
          </Box>
        ))}
      </Box>

      {/* Footer */}
      <Box p={2.5} borderTop={`1px solid ${SB.border}`}>
        <Button onClick={() => onNew(collections[0]?.id)} w="100%" size="sm" variant="outline"
          borderStyle="dashed" borderWidth="1.5px" borderColor={SB.border} color={SB.muted} fontSize="12px" fontWeight="normal"
          _hover={{ color: '#fff', borderColor: SB.muted, bg: SB.hover }}>
          + New Request
        </Button>
      </Box>

      {/* Full-URL hover tooltip — lets users understand what a request
          actually points to at a glance, without clicking into each one
          just to see the truncated name/URL expanded. Positioned below
          the mouse (not the row itself), matching how the context menu
          below is also mouse-position-anchored rather than element-anchored. */}
      {urlTip && (
        <Box
          position="fixed" top={`${urlTip.y + 16}px`} left={`${Math.min(urlTip.x, window.innerWidth - 420)}px`} zIndex={600}
          bg="#fff" borderWidth="1px" borderColor={C.border} borderRadius="8px"
          boxShadow="0 8px 30px rgba(0,0,0,0.13)" px={2.75} py={1.75}
          fontSize="11px" fontFamily={C.mono} color="#1a1a2e"
          maxW="400px" wordBreak="break-all" pointerEvents="none"
        >
          {urlTip.text}
        </Box>
      )}

      {/* Context menu — assign env */}
      <input
        ref={linkInputRef} type="file" webkitdirectory="" directory="" multiple style={{ display: 'none' }}
        onChange={e => {
          if (e.target.files?.length && linkColRef.current) onLinkFiles(linkColRef.current, e.target.files)
          e.target.value = ''
        }}
      />
      {ctxMenu && (
        <Box ref={ctxRef} position="fixed" top={`${ctxMenu.y}px`} left={`${ctxMenu.x}px`} zIndex={500}
          bg="#fff" borderWidth="1px" borderColor={C.border} borderRadius="10px"
          boxShadow="0 8px 30px rgba(0,0,0,0.13)" minW="180px" py={1.5} fontSize="12px" color="#1a1a2e">
          <Box px={3.5} pt={1} pb={2} fontSize="11px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".04em">
            Assign Environment
          </Box>
          {/* No env option */}
          <Flex
            onClick={() => { onAssignEnv(ctxMenu.colId, null); setCtxMenu(null) }}
            px={3.5} py={1.75} cursor="pointer" color="#64748b" align="center" gap={2}
            _hover={{ bg: '#f8f8fc' }}
          >
            <Text as="span" fontSize="14px">🚫</Text> None
          </Flex>
          {envs.length === 0 && (
            <Box px={3.5} py={1.5} color="#cbd5e1" fontSize="11px">No environments yet. Create one in the topbar.</Box>
          )}
          {envs.map(e => {
            const col = allCollections?.find(c => c.id === ctxMenu.colId)
            const isAssigned = col?.envId === e.id
            return (
              <Flex key={e.id}
                onClick={() => { onAssignEnv(ctxMenu.colId, e.id); setCtxMenu(null) }}
                px={3.5} py={1.75} cursor="pointer" align="center" gap={2}
                color={isAssigned ? C.pu : '#1a1a2e'} fontWeight={isAssigned ? 700 : 400}
                _hover={{ bg: '#f8f8fc' }}
              >
                <Box w="8px" h="8px" borderRadius="50%" bg={isAssigned ? C.pu : C.border} flexShrink={0} />
                {e.name}
                {isAssigned && <Text as="span" ml="auto" fontSize="11px">✓</Text>}
              </Flex>
            )
          })}
        </Box>
      )}
      {/* Delete confirmation -- shared by both the request row's ✕ and the
          collection row's 🗑, so there's exactly one confirmation flow to
          maintain rather than two near-duplicate ones. */}
      <AlertDialog isOpen={!!confirmDelete} leastDestructiveRef={cancelRef} onClose={() => setConfirmDelete(null)} isCentered>
        <AlertDialogOverlay>
          <AlertDialogContent borderRadius="12px">
            <AlertDialogHeader fontSize="14px" fontWeight={700} color="#1a1a2e">
              Delete {confirmDelete?.type === 'collection' ? 'collection' : 'request'}?
            </AlertDialogHeader>
            <AlertDialogBody fontSize="13px" color="#64748b">
              {confirmDelete?.type === 'collection'
                ? <>This deletes <b>{confirmDelete?.name}</b> and every request inside it. This can't be undone.</>
                : <>This deletes <b>{confirmDelete?.name}</b>. This can't be undone.</>}
            </AlertDialogBody>
            <AlertDialogFooter>
              <Button ref={cancelRef} onClick={() => setConfirmDelete(null)} size="sm" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal">
                Cancel
              </Button>
              <Button
                onClick={() => {
                  if (confirmDelete.type === 'collection') onDeleteCollection(confirmDelete.colId)
                  else onDeleteRequest(confirmDelete.colId, confirmDelete.reqId)
                  setConfirmDelete(null)
                }}
                ml={2} size="sm" bg={C.red} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }}
              >
                Delete
              </Button>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialogOverlay>
      </AlertDialog>
    </Box>
  )
}

// ── Drag look ──
// The row you picked up: dashed purple outline, faded. Where it will land:
// a mint line (or a mint-filled folder / collection). A dark label follows
// the mouse with what you're moving.
const DRAG_PU = '#A99FFB', DROP_MINT = '#2DD4BF'
const dropLine = (pos) => pos === 'before' ? `inset 0 3px 0 ${DROP_MINT}` : pos === 'after' ? `inset 0 -3px 0 ${DROP_MINT}` : undefined
export function setDragLabel(e, text, sub) {
  try {
    const el = document.createElement('div')
    el.style.cssText = 'position:fixed;top:-200px;left:-200px;display:flex;align-items:center;gap:8px;padding:6px 12px 6px 9px;'
      + 'background:#161828;color:#fff;border:1.5px solid ' + DRAG_PU + ';border-radius:8px;font:600 12px Segoe UI,system-ui,sans-serif;'
      + 'box-shadow:0 6px 18px rgba(0,0,0,.35);white-space:nowrap;max-width:280px;overflow:hidden;text-overflow:ellipsis;z-index:9999'
    const grip = document.createElement('span'); grip.textContent = '⠿'; grip.style.cssText = 'color:' + DRAG_PU + ';font-size:13px'
    const tag = document.createElement('span'); tag.textContent = sub || ''; tag.style.cssText = 'color:' + DROP_MINT + ';font:700 10px JetBrains Mono,Consolas,monospace'
    const name = document.createElement('span'); name.textContent = text
    el.append(grip); if (sub) el.append(tag); el.append(name)
    document.body.appendChild(el)
    e.dataTransfer.setDragImage(el, 14, 14)
    setTimeout(() => el.remove(), 0)
  } catch { /* the browser's own drag picture is used */ }
}

const RequestRow = memo(function RequestRow({ colId, req, indent, active, renaming, onSelect, onHover, onAskDelete, onRename, onRenamingDone,
  canDrag, dropPos, isDragging, onDragStartRow, onDragOverRow, onDropRow, onDragEndRow }) {
  const mc = MC[req.method] || MC.GET
  const fullUrl = req.url || req.name
  // The full-URL popup waits a moment (so it doesn't flash while you move
  // through the list), closes on any click, and never shows while this row's
  // name is being edited -- it used to sit right over the rename box.
  const tipTimer = useRef(null), editingRef = useRef(false)
  const hideTip = () => { clearTimeout(tipTimer.current); onHover(null) }
  useEffect(() => () => clearTimeout(tipTimer.current), [])
  useEffect(() => { if (renaming) { editingRef.current = true; hideTip() } }, [renaming]) // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <Flex onClick={() => onSelect(req.id)}
      onMouseEnter={e => {
        if (editingRef.current) return
        const x = e.clientX, y = e.clientY
        clearTimeout(tipTimer.current)
        tipTimer.current = setTimeout(() => { if (!editingRef.current) onHover({ text: fullUrl, x, y }) }, 600)
      }}
      onMouseLeave={hideTip}
      onMouseDown={hideTip}
      draggable={canDrag ? true : undefined}
      onDragStart={e => { if (editingRef.current) { e.preventDefault(); return } hideTip(); setDragLabel(e, req.name || fullUrl, req.method); onDragStartRow?.(colId, req.id, e) }}
      onDragOver={e => onDragOverRow?.(colId, req, e)}
      onDrop={e => onDropRow?.(colId, req, e)}
      onDragEnd={() => onDragEndRow?.()}
      boxShadow={dropLine(dropPos)}
      position="relative" align="center" gap={2} py={1.5} pl={indent} pr={2.5} cursor={canDrag ? 'grab' : 'pointer'} role="group"
      _active={canDrag ? { cursor: 'grabbing' } : undefined}
      bg={isDragging ? 'rgba(169,159,251,0.14)' : active ? SB.active : 'transparent'} _hover={{ bg: isDragging ? 'rgba(169,159,251,0.14)' : active ? SB.active : SB.hover }}
      opacity={isDragging ? 0.6 : 1}
      outline={isDragging ? `1.5px dashed ${DRAG_PU}` : undefined} outlineOffset="-2px"
      borderLeft={active ? `2.5px solid ${C.pu}` : '2.5px solid transparent'}>
      {/* grip: shows on hover -- the row can be dragged */}
      {canDrag && (
        <Box as="span" aria-hidden position="absolute" left={`calc(${typeof indent === 'number' ? indent * 4 + 'px' : indent || '16px'} - 13px)`} top="50%" transform="translateY(-50%)"
          fontSize="13px" fontWeight={700} lineHeight={1} color={isDragging ? DRAG_PU : '#D9D3FF'} textShadow="0 0 6px rgba(169,159,251,0.55)" opacity={isDragging ? 1 : 0} _groupHover={{ opacity: 1 }} pointerEvents="none">⠿</Box>
      )}
      <Text as="span" fontSize="9px" fontWeight={700} color={DARK_METHOD[req.method] || mc.text} minW="34px" flexShrink={0} fontFamily={C.mono}>{req.method}</Text>
      <EditableText
        value={req.name}
        placeholder="Untitled request"
        onSave={name => onRename?.(colId, req.id, name)}
        editing={renaming ? true : undefined}
        onEditingChange={v => { editingRef.current = v; if (v) hideTip(); if (!v && renaming) onRenamingDone?.() }}
        stopPropagation={false}
        textProps={{ flex: 1, fontSize: '12px', color: active ? '#fff' : SB.text2 }}
        inputProps={{ fontSize: '12px', h: '22px', color: '#fff', bg: 'rgba(124,106,247,0.22)', _placeholder: { color: SB.muted } }}
      />
      <IconButton
        aria-label="Delete request"
        icon={<span>✕</span>}
        onClick={e => { e.stopPropagation(); onAskDelete(colId, req) }}
        size="xs" w="18px" h="18px" minW="18px" variant="ghost" color={SB.faint} fontSize="10px" borderRadius="4px"
        opacity={0} _groupHover={{ opacity: 1 }} _focus={{ opacity: 1 }}
        _hover={{ color: SB.red, bg: 'rgba(248,113,113,0.12)' }}
      />
    </Flex>
  )
})
