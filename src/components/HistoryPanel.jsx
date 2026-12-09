import { useState, useEffect } from 'react'
import {
  Drawer, DrawerOverlay, DrawerContent, DrawerHeader, DrawerCloseButton,
  Box, Flex, Text, Button, IconButton, Select, Badge, Tooltip, Progress,
  Tabs, TabList, Tab, TabPanels, TabPanel, FormControl, FormLabel, FormHelperText,
} from '@chakra-ui/react'
import { C, MC, SC } from '../constants.jsx'
import { KEEP_DAY_OPTIONS, keepDaysLabel, csvRunsAvailable, listRuns, deleteRun, totalRunsSize, formatBytes } from '../utils/csvRunStore.js'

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

export default function HistoryPanel({ history, onSelect, onClear, onClose, keepDays = 0, onKeepDaysChange, onOpenCsvRun, requestExists }) {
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
  const removeRun = async (id) => {
    await deleteRun(id).catch(() => {})
    window.dispatchEvent(new CustomEvent('apm-csv-run-deleted', { detail: id }))   // a runner showing it empties itself
    setConfirmDel(null)
    loadRuns()
  }

  const requestList = history.length === 0 ? (
    <Box p={10} fontSize="12px" color="gray.400" textAlign="center"><Box fontSize="32px" mb={2}>🕐</Box>No history yet</Box>
  ) : history.map((h, i) => (
    <Box key={i} as="button" type="button" onClick={() => { onSelect(h); onClose() }} display="block" w="100%" textAlign="left"
      px={4} py={2.5} borderBottom={`1px solid ${C.border}`} transition="background .1s" _hover={{ bg: '#f8f8fc' }} _focusVisible={{ outline: `2px solid ${C.pu}`, outlineOffset: '-2px' }}>
      <Flex gap={2} align="center" mb={1}>
        <MethodTag method={h.method} />
        {h.status && <Text as="span" fontSize="10px" fontWeight={700} color={SC(h.status)} fontFamily={C.mono}>{h.status}</Text>}
        <Text as="span" fontSize="10px" color="gray.500" ml="auto">{whenText(h)}</Text>
      </Flex>
      <Text fontSize="11px" color="gray.500" noOfLines={1} fontFamily={C.mono} mb={0.5}>{h.url}</Text>
      <Text fontSize="10px" color={C.pu}>Click to load →</Text>
    </Box>
  ))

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
              cursor="pointer" onClick={() => { onOpenCsvRun?.(m); onClose() }}
              _focusVisible={{ outline: `2px solid ${C.pu}`, outlineOffset: '-2px' }}>
              <Flex gap={2} align="center" mb={1}>
                <MethodTag method={m.method} />
                <Text fontSize="12px" fontWeight={600} color="gray.800" noOfLines={1} flex={1} minW={0}>{m.requestName || m.url}</Text>
                <Text fontSize="10px" color="gray.500" whiteSpace="nowrap">{whenText({ ts: m.ranAt || m.createdAt || m.updatedAt })}</Text>
              </Flex>
              <Text fontSize="11px" color="gray.600" noOfLines={1}>{m.label || 'CSV run'}</Text>
              <Progress value={pct} size="xs" colorScheme={m.failed ? 'orange' : 'green'} borderRadius="full" my={1.5} bg="gray.100" aria-label={`${pct}% done`} />
              <Flex gap={2} align="center" wrap="wrap" fontSize="10.5px" fontFamily={C.mono} color="gray.600">
                <Text as="span">{m.done || 0}/{m.total || 0}</Text>
                <Badge colorScheme="green" variant="subtle" fontSize="10px" textTransform="none">✓ {m.passed || 0}</Badge>
                <Badge colorScheme="red" variant="subtle" fontSize="10px" textTransform="none">✗ {m.failed || 0}</Badge>
                <Badge colorScheme={STATUS_SCHEME[m.status] || 'gray'} variant="outline" fontSize="10px" textTransform="none">{m.status}</Badge>
                {m.sizeBytes ? <Text as="span" color="gray.400">{formatBytes(m.sizeBytes)}</Text> : null}
              </Flex>
              {!exists && <Text fontSize="10px" color="orange.600" mt={1}>Its request was deleted — opening this restores the request</Text>}
            </Box>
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
