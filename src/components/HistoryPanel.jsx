import { useState, useEffect, useRef } from 'react'
import {
  Drawer, DrawerOverlay, DrawerContent, DrawerHeader, DrawerCloseButton,
  Box, Flex, Text, Button, IconButton, Select, Badge, Tooltip, Progress, Input,
  Tabs, TabList, Tab, TabPanels, TabPanel, FormControl, FormLabel, FormHelperText,
} from '@chakra-ui/react'
import { C, MC, SC } from '../constants.jsx'
import { KEEP_DAY_OPTIONS, keepDaysLabel, csvRunsAvailable, listRuns, deleteRun, renameRun, totalRunsSize, formatBytes } from '../utils/csvRunStore.js'

// Always the full date and time, e.g. "6 Dec 2026, 10:42 AM"
const whenText = (h) => {
  if (!h.ts) return h.time
  const d = new Date(h.ts)
  return `${d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' })}, ${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
}

const STATUS_SCHEME = { finished: 'green', running: 'purple', interrupted: 'orange', stopped: 'orange', ready: 'gray' }

function MethodTag({ method }) {
  const mc = MC[method] || MC.GET
  return (
    <Badge fontSize="9px" fontFamily={C.mono} color={mc.text} bg={mc.bg} borderWidth="1px" borderColor={mc.border} borderRadius="3px" px={1} flexShrink={0}>
      {method || 'GET'}
    </Badge>
  )
}

// Inline box for giving a History entry a name of your own. Enter or
// clicking away saves; Esc cancels; saving it empty goes back to the default.
function NameBox({ initial, placeholder, onSave, onCancel }) {
  const [v, setV] = useState(initial || '')
  const done = useRef(false)
  const finish = (save) => { if (done.current) return; done.current = true; save ? onSave(v.trim()) : onCancel() }
  return (
    <Input autoFocus size="xs" h="26px" fontSize="12px" fontWeight={600} value={v} maxLength={120}
      placeholder={placeholder} onChange={e => setV(e.target.value)} onFocus={e => e.target.select()}
      onClick={e => e.stopPropagation()}
      onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') finish(true); else if (e.key === 'Escape') finish(false) }}
      onBlur={() => finish(true)}
      borderColor={C.pu} focusBorderColor={C.pu} bg="#fff" borderRadius="5px" aria-label="Name for this history entry" />
  )
}
const RenameBtn = ({ onClick }) => (
  <Tooltip label="Rename" hasArrow fontSize="11px" openDelay={300}>
    <IconButton aria-label="Rename" icon={<span>✎</span>} size="xs" variant="ghost" color="gray.400" minW="22px" h="22px" mt={2}
      _hover={{ color: C.pu, bg: 'rgba(124,106,247,0.08)' }} onClick={e => { e.stopPropagation(); onClick() }} />
  </Tooltip>
)
const lastSeg = (url) => String(url || '').split('?')[0].split('/').filter(Boolean).pop() || 'Request'

export default function HistoryPanel({ history, onSelect, onClear, onClose, keepDays = 0, onKeepDaysChange, onOpenCsvRun, requestExists, onRenameHistory }) {
  const [editing, setEditing] = useState(null)   // 'req:<index>' | 'run:<id>'
  // two tabs: requests sent, and saved CSV runs (desktop app only)
  const hasRuns = csvRunsAvailable()
  const [tabIndex, setTabIndex] = useState(0)
  const [runs, setRuns] = useState([])
  const [runsSize, setRunsSize] = useState(0)
  const [confirmDel, setConfirmDel] = useState(null)
  const loadRuns = () => {
    listRuns().then(l => setRuns(l || [])).catch(() => setRuns([]))
    totalRunsSize().then(n => setRunsSize(n || 0)).catch(() => {})
  }
  useEffect(() => { if (hasRuns) loadRuns() }, [hasRuns, keepDays]) // eslint-disable-line react-hooks/exhaustive-deps
  // Live, driven by events (no polling): each time a run saves its progress it
  // fires 'apm-csv-run-updated', and that run's count / bar / status update
  // at once. Updates are batched to one redraw per frame. A run not in the
  // list yet (just started) reloads the list; sizes on disk refresh at most
  // every 10 s while updates are coming in, and when a run stops or finishes.
  const pendingRef = useRef(new Map())
  const runsRef = useRef(runs)
  runsRef.current = runs
  const frameRef = useRef(0)
  const sizeTimerRef = useRef(null)
  useEffect(() => {
    if (!hasRuns) return
    const refreshSizes = () => {
      sizeTimerRef.current = null
      listRuns().then(l => {
        if (!l) return
        const size = new Map(l.map(m => [m.id, m.sizeBytes]))
        setRuns(cur => cur.map(m => (size.has(m.id) && size.get(m.id) !== m.sizeBytes ? { ...m, sizeBytes: size.get(m.id) } : m)))
      }).catch(() => {})
      totalRunsSize().then(n => setRunsSize(n || 0)).catch(() => {})
    }
    const flush = () => {
      frameRef.current = 0
      const batch = pendingRef.current
      pendingRef.current = new Map()
      // decide from the list as last drawn: a run not in it (just started), or
      // one that stopped / finished, reloads the list (fresh sizes + order)
      const byId = new Map(runsRef.current.map(m => [m.id, m]))
      let unknown = false, ended = false
      batch.forEach((meta, id) => {
        const m = byId.get(id)
        if (!m) unknown = true
        else if (m.status === 'running' && meta.status !== 'running') ended = true
      })
      setRuns(cur => cur.map(m => {
        const meta = batch.get(m.id)
        return meta ? { ...m, ...meta, sizeBytes: m.sizeBytes, customName: m.customName } : m
      }))
      if (unknown || ended) loadRuns()
      else if (!sizeTimerRef.current) sizeTimerRef.current = setTimeout(refreshSizes, 10000)
    }
    const onUpdate = (e) => {
      const { id, meta } = e.detail || {}
      if (!id || !meta) return
      pendingRef.current.set(id, meta)
      if (!frameRef.current) frameRef.current = requestAnimationFrame(flush)
    }
    const onRemove = (e) => {
      const id = e.detail?.id
      if (!id) return
      setRuns(cur => cur.filter(m => m.id !== id))
      totalRunsSize().then(n => setRunsSize(n || 0)).catch(() => {})
    }
    const onRenamed = (e) => {
      const { id, name } = e.detail || {}
      if (id) setRuns(cur => cur.map(m => (m.id === id ? { ...m, customName: name || undefined } : m)))
    }
    window.addEventListener('apm-csv-run-updated', onUpdate)
    window.addEventListener('apm-csv-run-removed', onRemove)
    window.addEventListener('apm-csv-run-renamed', onRenamed)
    return () => {
      window.removeEventListener('apm-csv-run-updated', onUpdate)
      window.removeEventListener('apm-csv-run-removed', onRemove)
      window.removeEventListener('apm-csv-run-renamed', onRenamed)
      cancelAnimationFrame(frameRef.current); frameRef.current = 0
      clearTimeout(sizeTimerRef.current); sizeTimerRef.current = null
    }
  }, [hasRuns]) // eslint-disable-line react-hooks/exhaustive-deps
  const removeRun = async (id) => {
    await deleteRun(id).catch(() => {})
    window.dispatchEvent(new CustomEvent('apm-csv-run-deleted', { detail: id }))   // a runner showing it empties itself
    setConfirmDel(null)
    loadRuns()
  }

  const requestList = history.length === 0 ? (
    <Box p={10} fontSize="12px" color="gray.400" textAlign="center"><Box fontSize="32px" mb={2}>🕐</Box>No history yet</Box>
  ) : history.map((h, i) => {
    const key = 'req:' + i
    const defName = h.snap?.name || lastSeg(h.url)
    return (
      <Flex key={i} align="flex-start" gap={1} pr={2} borderBottom={`1px solid ${C.border}`} _hover={{ bg: '#f8f8fc' }} transition="background .1s">
        <Box as={editing === key ? 'div' : 'button'} type={editing === key ? undefined : 'button'} flex={1} minW={0} textAlign="left" px={4} py={2.5}
          onClick={() => { if (editing !== key) { onSelect(h); onClose() } }} _focusVisible={{ outline: `2px solid ${C.pu}`, outlineOffset: '-2px' }}>
          <Flex gap={2} align="center" mb={1}>
            <MethodTag method={h.method} />
            {h.status && <Text as="span" fontSize="10px" fontWeight={700} color={SC(h.status)} fontFamily={C.mono}>{h.status}</Text>}
            <Text as="span" fontSize="10px" color="gray.500" ml="auto">{whenText(h)}</Text>
          </Flex>
          {editing === key ? (
            <Box mb={1}>
              <NameBox initial={h.name || ''} placeholder={defName}
                onSave={name => { onRenameHistory?.(h, name); setEditing(null) }} onCancel={() => setEditing(null)} />
            </Box>
          ) : h.name ? (
            <Text fontSize="12px" fontWeight={600} color="gray.800" noOfLines={1} mb={0.5} title={h.name}>{h.name}</Text>
          ) : null}
          <Text fontSize="11px" color="gray.500" noOfLines={1} fontFamily={C.mono} mb={0.5}>{h.url}</Text>
          <Text fontSize="10px" color={C.pu}>Click to load →</Text>
        </Box>
        {editing !== key && <RenameBtn onClick={() => setEditing(key)} />}
      </Flex>
    )
  })

  const runList = (
    <>
      <Text px={4} py={1.5} fontSize="10.5px" color="gray.500" borderBottom={`1px solid ${C.border}`}>
        {runs.length} saved run{runs.length === 1 ? '' : 's'} · {formatBytes(runsSize)} on disk · click one to open it in its request's CSV runner
      </Text>
      {!runs.length && <Box p={10} fontSize="12px" color="gray.400" textAlign="center"><Box fontSize="32px" mb={2}>📊</Box>No saved CSV runs</Box>}
      {runs.map(m => {
        const exists = requestExists ? requestExists(m.requestId) : true
        const pct = m.total ? Math.round(((m.done || 0) / m.total) * 100) : 0
        const confirming = confirmDel === m.id
        return (
          <Flex key={m.id} align="flex-start" gap={1} pr={2} borderBottom={`1px solid ${C.border}`} _hover={{ bg: '#f8f8fc' }} transition="background .1s">
            <Box as="button" type="button" flex={1} minW={0} textAlign="left" px={4} py={2.5}
              cursor="pointer" onClick={() => { if (editing === 'run:' + m.id) return; onOpenCsvRun?.(m); onClose() }}
              _focusVisible={{ outline: `2px solid ${C.pu}`, outlineOffset: '-2px' }}>
              <Flex gap={2} align="center" mb={1}>
                <MethodTag method={m.method} />
                {editing === 'run:' + m.id ? (
                  <Box flex={1} minW={0}>
                    <NameBox initial={m.customName || ''} placeholder={m.requestName || m.url || 'CSV run'}
                      onSave={name => {
                        setEditing(null)
                        setRuns(cur => cur.map(x => (x.id === m.id ? { ...x, customName: name || undefined } : x)))
                        renameRun(m.id, name).catch(() => loadRuns())
                      }}
                      onCancel={() => setEditing(null)} />
                  </Box>
                ) : (
                  <Text fontSize="12px" fontWeight={600} color="gray.800" noOfLines={1} flex={1} minW={0}
                    title={m.customName ? `${m.customName} — ${m.requestName || m.url}` : undefined}>{m.customName || m.requestName || m.url}</Text>
                )}
                <Text fontSize="10px" color="gray.500" whiteSpace="nowrap">{whenText({ ts: m.ranAt || m.createdAt || m.updatedAt })}</Text>
              </Flex>
              <Text fontSize="11px" color="gray.600" noOfLines={1}>{m.customName ? `${m.requestName || m.url} · ` : ''}{m.label || 'CSV run'}</Text>
              <Progress value={pct} size="xs" colorScheme={m.failed ? 'orange' : 'green'} borderRadius="full" my={1.5} bg="gray.100" aria-label={`${pct}% done`} />
              <Flex gap={2} align="center" wrap="wrap" fontSize="10.5px" fontFamily={C.mono} color="gray.600">
                {/* the run's own saved count (rows run / total) -- kept even if
                    its result rows can't be read. Orange until it's done. */}
                {(() => {
                  const done = (m.status === 'finished' && (m.done || 0) >= (m.total || 0))
                  return (
                    <Flex as="span" align="center" gap={1.5}>
                    <Text as="span" fontFamily="body" fontSize="11px" fontWeight={600} color="gray.700">Last run</Text>
                    <Badge colorScheme={done ? 'green' : 'orange'} variant="subtle" fontSize="10px" textTransform="none" fontWeight={700}
                      title={`${done ? 'Done' : 'Last row run'}: ${(m.done || 0).toLocaleString()} of ${(m.total || 0).toLocaleString()}`}>
                      {(m.done || 0).toLocaleString()} / {(m.total || 0).toLocaleString()}
                    </Badge>
                    </Flex>
                  )
                })()}
                <Badge colorScheme="green" variant="subtle" fontSize="10px" textTransform="none" title="Passed">✓ {(m.passed || 0).toLocaleString()}</Badge>
                <Badge colorScheme="red" variant="subtle" fontSize="10px" textTransform="none" title="Failed + errors">✗ {(m.failed || 0).toLocaleString()}</Badge>
                <Badge colorScheme={STATUS_SCHEME[m.status] || 'gray'} variant="outline" fontSize="10px" textTransform="none">{m.status}</Badge>
                {m.sizeBytes ? <Text as="span" color="gray.400">{formatBytes(m.sizeBytes)}</Text> : null}
              </Flex>
              {!exists && <Text fontSize="10px" color="orange.600" mt={1}>Its request was deleted — opening this restores the request</Text>}
            </Box>
            {editing !== 'run:' + m.id && <RenameBtn onClick={() => setEditing('run:' + m.id)} />}
            <Tooltip label={m.status === 'running' ? 'Stop the run before deleting it' : confirming ? 'Click again to delete' : 'Delete this saved run'} hasArrow fontSize="11px" openDelay={300}>
              {confirming ? (
                <Button mt={2} size="xs" colorScheme="red" onClick={() => removeRun(m.id)} onBlur={() => setConfirmDel(null)}>Delete?</Button>
              ) : (
                <IconButton mt={2} size="xs" variant="ghost" color="gray.400" aria-label="Delete this saved run" icon={<span>✕</span>}
                  isDisabled={m.status === 'running'} onClick={() => setConfirmDel(m.id)} />
              )}
            </Tooltip>
          </Flex>
        )
      })}
    </>
  )

  return (
    <Drawer isOpen onClose={onClose} placement="right" size="sm">
      <DrawerOverlay bg="rgba(0,0,0,0.3)" />
      <DrawerContent maxW="380px" borderLeft={`1px solid ${C.border}`}>
        <DrawerCloseButton size="sm" top={3} color="gray.400" />
        <DrawerHeader px={4} py={3} pr={12} borderBottom={`1px solid ${C.border}`} display="flex" alignItems="center" gap={2}>
          <Text fontSize="13px" fontWeight={700} color="gray.800">History</Text>
          {tabIndex === 0 && history.length > 0 && (
            <Button onClick={onClear} size="xs" variant="outline" colorScheme="red" fontWeight="normal" fontSize="11px" ml="auto">Clear all</Button>
          )}
        </DrawerHeader>

        {/* Global setting: request history + saved CSV runs */}
        {onKeepDaysChange && (
          <FormControl px={4} py={2} borderBottom={`1px solid ${C.border}`} bg="#fafafe">
            <Flex align="center" gap={2}>
              <FormLabel htmlFor="keep-history-days" m={0} fontSize="12px" fontWeight="normal" color="gray.600" whiteSpace="nowrap">Keep history for</FormLabel>
              <Select id="keep-history-days" size="sm" w="auto" minW="120px" flexShrink={0} value={keepDays}
                onChange={e => onKeepDaysChange(Number(e.target.value))} bg="white" borderRadius="md" fontSize="12px">
                {KEEP_DAY_OPTIONS.map(n => <option key={n} value={n}>{keepDaysLabel(n)}</option>)}
              </Select>
            </Flex>
            <FormHelperText fontSize="10.5px" color="gray.500" mt={1}>
              {keepDays ? `Requests and saved CSV runs older than ${keepDaysLabel(keepDays)} are deleted automatically.` : 'Nothing is deleted automatically.'}
            </FormHelperText>
          </FormControl>
        )}

        {hasRuns ? (
          <Tabs index={tabIndex} onChange={i => { setTabIndex(i); setConfirmDel(null); if (i === 1) loadRuns() }}
            colorScheme="purple" size="sm" display="flex" flexDirection="column" flex={1} minH={0} isLazy>
            <TabList px={2}>
              <Tab fontSize="12px">Requests <Badge ml={1.5} colorScheme="gray" fontSize="10px">{history.length}</Badge></Tab>
              <Tab fontSize="12px">CSV runs <Badge ml={1.5} colorScheme="gray" fontSize="10px">{runs.length}</Badge></Tab>
            </TabList>
            <TabPanels flex={1} minH={0} overflowY="auto">
              <TabPanel p={0}>{requestList}</TabPanel>
              <TabPanel p={0}>{runList}</TabPanel>
            </TabPanels>
          </Tabs>
        ) : (
          <Box flex={1} overflowY="auto">{requestList}</Box>
        )}
      </DrawerContent>
    </Drawer>
  )
}
