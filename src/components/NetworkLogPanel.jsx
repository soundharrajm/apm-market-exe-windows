import { useState } from 'react'
import {
  Drawer, DrawerOverlay, DrawerContent, Box, Flex, Text, Button, IconButton,
} from '@chakra-ui/react'
import { C, MC, SC } from '../constants.jsx'

function HeaderList({ headers }) {
  const entries = Object.entries(headers || {})
  if (entries.length === 0) return <Text fontSize="11px" color="#cbd5e1" fontStyle="italic">(none)</Text>
  return (
    <Box>
      {entries.map(([k, v]) => (
        <Flex key={k} gap={1.5} fontSize="11px" py={0.5} fontFamily={C.mono}>
          <Text color={C.pu} fontWeight={700} flexShrink={0}>{k}:</Text>
          <Text color="#475569" wordBreak="break-all">{v}</Text>
        </Flex>
      ))}
    </Box>
  )
}

export default function NetworkLogPanel({ log, onClear, onClose }) {
  const [expandedIdx, setExpandedIdx] = useState(null)

  return (
    <Drawer isOpen onClose={onClose} placement="right" size="md">
      <DrawerOverlay bg="rgba(0,0,0,0.3)" />
      <DrawerContent maxW="480px" borderLeft={`1px solid ${C.border}`}>
        <Flex px={4} py={3.5} borderBottom={`1px solid ${C.border}`} align="center" justify="space-between">
          <Box>
            <Text fontSize="13px" fontWeight={700} color="#1a1a2e">Network Log</Text>
            <Text fontSize="10px" color="#94a3b8">
              Requests run in the Node.js main process, invisible to DevTools' own Network tab -- this is the only visibility into them.
            </Text>
          </Box>
          <Flex gap={2} align="center" flexShrink={0}>
            {log.length > 0 && (
              <Button
                onClick={onClear} size="xs" variant="outline"
                color={C.red} borderColor="rgba(220,38,38,0.2)" bg="rgba(220,38,38,0.06)"
                fontWeight="normal" fontSize="11px"
              >
                Clear all
              </Button>
            )}
            <IconButton aria-label="Close" icon={<span>✕</span>} onClick={onClose} size="sm" variant="ghost" color="#94a3b8" fontSize="16px" />
          </Flex>
        </Flex>

        {log.length === 0 ? (
          <Box p={10} fontSize="12px" color="#cbd5e1" textAlign="center">
            <Box fontSize="32px" mb={2}>📡</Box>No requests logged yet
          </Box>
        ) : (
          <Box flex={1} overflowY="auto">
            {log.map((entry, i) => {
              const mc = MC[entry.method] || MC.GET
              const sc = entry.error ? C.red : SC(entry.status)
              const isExpanded = expandedIdx === i
              return (
                <Box key={i} borderBottom={`1px solid ${C.border}`}>
                  <Box
                    onClick={() => setExpandedIdx(isExpanded ? null : i)}
                    px={4} py={2.5} cursor="pointer" transition="background .1s" _hover={{ bg: '#f8f8fc' }}
                  >
                    <Flex gap={2} align="center" mb={1}>
                      <Text as="span" fontSize="9px" fontWeight={700} color={mc.text} bg={mc.bg} border={`1px solid ${mc.border}`} borderRadius="3px" px={1} fontFamily={C.mono}>
                        {entry.method}
                      </Text>
                      <Text as="span" fontSize="10px" fontWeight={700} color={sc} fontFamily={C.mono}>
                        {entry.error ? 'ERROR' : entry.status}
                      </Text>
                      {entry.source === 'player' && (
                        <Text as="span" fontSize="9.5px" fontWeight={700} color="#0f766e" bg="rgba(45,212,191,0.14)" border="1px solid rgba(45,212,191,0.4)" borderRadius="3px" px={1}
                          title="From the DRM player window — sent by API Market">▶ player · {entry.kind || 'request'}</Text>
                      )}
                      <Text as="span" fontSize="10px" color="#94a3b8" fontFamily={C.mono}>{entry.durationMs}ms</Text>
                      {entry.size > 0 && <Text as="span" fontSize="10px" color="#94a3b8" fontFamily={C.mono}>{(entry.size / 1000).toFixed(1)}KB</Text>}
                      <Text as="span" fontSize="9px" color="#cbd5e1" ml="auto">{new Date(entry.timestamp).toLocaleTimeString()}</Text>
                    </Flex>
                    <Text fontSize="11px" color="#94a3b8" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap" fontFamily={C.mono}>
                      {entry.url}
                    </Text>
                    {entry.error && <Text fontSize="11px" color={C.red} mt={0.5}>{entry.error}</Text>}
                    <Text fontSize="10px" color={C.pu} mt={0.5}>{isExpanded ? '▾ Hide details' : '▸ Show details'}</Text>
                  </Box>
                  {isExpanded && (
                    <Box px={4} pb={3} bg="#fafafa">
                      <Text fontSize="10px" fontWeight={700} color="#64748b" textTransform="uppercase" mt={1} mb={1}>Request Headers</Text>
                      <HeaderList headers={entry.requestHeaders} />
                      <Text fontSize="10px" fontWeight={700} color="#64748b" textTransform="uppercase" mt={2} mb={1}>Response Headers</Text>
                      <HeaderList headers={entry.responseHeaders} />
                      {entry.responseBody && (
                        <Box mt={2}>
                          <Text fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".05em" mb={1}>Response body</Text>
                          <Text as="pre" fontSize="11px" fontFamily={C.mono} color={C.red} whiteSpace="pre-wrap" wordBreak="break-all" bg="#fef2f2" p={2} borderRadius="4px" maxH="200px" overflowY="auto">{entry.responseBody}</Text>
                        </Box>
                      )}
                    </Box>
                  )}
                </Box>
              )
            })}
          </Box>
        )}
      </DrawerContent>
    </Drawer>
  )
}
