import { useState, useEffect } from 'react'
import {
  Modal, ModalOverlay, ModalContent, Box, Flex, Text, IconButton, Button, Input,
} from '@chakra-ui/react'
import { C } from '../constants.jsx'
import KeyValueEditor from './KeyValueEditor.jsx'

// Environment manager. Environments are standalone variable sets (like
// Postman): exactly one can be "in use" at a time, and its variables apply to
// every request in every collection. Which env is in use is chosen here
// (● / "Use this environment") or from the topbar selector.
//
// Props:
//   envs, selected, onSelect(id)         -- which env is shown on the right
//   inUse, onUse(id | null)              -- which env is applied to requests
//   onUpdate(id, vars), onRename(id, name), onAdd(), onDuplicate(id),
//   onDelete(id), onExport(env), onImport(), onClose()
export default function EnvPanel({
  envs, selected, onSelect, inUse, onUse,
  onUpdate, onRename, onAdd, onDuplicate, onDelete, onExport, onImport, onClose,
}) {
  const ae = envs.find(e => e.id === selected) || null
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [filter, setFilter] = useState('')

  useEffect(() => { setEditingName(false) }, [selected])

  const varCount = (e) => (e.vars || []).filter(v => v.key).length
  const saveName = () => {
    const n = nameDraft.trim()
    if (ae && n && n !== ae.name) onRename(ae.id, n)
    setEditingName(false)
  }
  const shown = envs.filter(e => !filter.trim() || e.name.toLowerCase().includes(filter.trim().toLowerCase()))

  const Dot = ({ on }) => (
    <Box w="10px" h="10px" borderRadius="50%" flexShrink={0}
      borderWidth="2px" borderColor={on ? C.green : '#cbd5e1'} bg={on ? C.green : 'transparent'} />
  )

  return (
    <Modal isOpen onClose={onClose} isCentered size="4xl">
      <ModalOverlay bg="rgba(0,0,0,0.3)" />
      <ModalContent maxW="820px" h="78vh" borderRadius="14px" border={`1px solid ${C.border}`} overflow="hidden">
        <Flex h="100%">
          {/* ── Left: environment list ── */}
          <Box w="240px" borderRight={`1px solid ${C.border}`} display="flex" flexDirection="column" bg="#fafafe">
            <Flex px={3.5} py={3} borderBottom={`1px solid ${C.border}`} align="center" justify="space-between">
              <Text fontSize="12px" fontWeight={700} color="#1a1a2e">Environments</Text>
              {onImport && (
                <Button onClick={onImport} size="xs" variant="ghost" color="#64748b" fontWeight="normal" fontSize="11px" title="Import a Postman environment (.json / .yaml)">
                  ↑ Import
                </Button>
              )}
            </Flex>

            {envs.length > 6 && (
              <Box px={2.5} pt={2}>
                <Input size="xs" borderRadius="6px" placeholder="Search…" value={filter} onChange={e => setFilter(e.target.value)} />
              </Box>
            )}

            <Box flex={1} overflowY="auto" py={1}>
              {/* No environment */}
              <Flex
                onClick={() => onUse(null)} px={3.5} py={2} cursor="pointer" align="center" gap={2.5}
                _hover={{ bg: 'rgba(0,0,0,0.03)' }} title="Send requests without any environment variables"
              >
                <Dot on={!inUse} />
                <Text fontSize="12px" color={!inUse ? '#1a1a2e' : '#64748b'} fontWeight={!inUse ? 700 : 400} fontStyle="italic">
                  No environment
                </Text>
              </Flex>

              {shown.map(e => {
                const isSel = selected === e.id
                const isUsed = inUse === e.id
                return (
                  <Flex
                    key={e.id} onClick={() => onSelect(e.id)}
                    px={3.5} py={2} cursor="pointer" align="center" gap={2.5}
                    bg={isSel ? 'rgba(124,106,247,0.08)' : 'transparent'}
                    borderLeft={isSel ? `2.5px solid ${C.pu}` : '2.5px solid transparent'}
                    _hover={{ bg: isSel ? 'rgba(124,106,247,0.10)' : 'rgba(0,0,0,0.03)' }}
                  >
                    <Box
                      as="button" aria-label={isUsed ? `${e.name} is in use` : `Use ${e.name}`}
                      title={isUsed ? 'In use' : 'Use this environment'}
                      onClick={ev => { ev.stopPropagation(); onUse(e.id) }}
                      p="3px" m="-3px" borderRadius="50%" _hover={{ bg: 'rgba(22,163,74,0.12)' }}
                    >
                      <Dot on={isUsed} />
                    </Box>
                    <Box flex={1} minW={0}>
                      <Text fontSize="12px" color={isSel || isUsed ? '#1a1a2e' : '#475569'} fontWeight={isUsed ? 700 : 500}
                        overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{e.name}</Text>
                      <Text fontSize="10px" color="#94a3b8">{varCount(e)} variable{varCount(e) === 1 ? '' : 's'}{isUsed ? ' · in use' : ''}</Text>
                    </Box>
                  </Flex>
                )
              })}
              {filter.trim() && !shown.length && (
                <Text px={3.5} py={2} fontSize="11px" color="#94a3b8">No environment matches "{filter}"</Text>
              )}
            </Box>

            <Box p={2.5} borderTop={`1px solid ${C.border}`}>
              <Button onClick={onAdd} w="100%" size="sm" variant="outline" borderStyle="dashed" borderWidth="1.5px"
                borderColor={C.border} color="#64748b" fontSize="11px" fontWeight="normal">
                + New Environment
              </Button>
            </Box>
          </Box>

          {/* ── Right: selected environment ── */}
          <Box flex={1} display="flex" flexDirection="column" minW={0}>
            <Flex px={4} py={2.5} borderBottom={`1px solid ${C.border}`} align="center" gap={2}>
              <Box flex={1} minW={0}>
                {ae && editingName ? (
                  <Input
                    autoFocus size="sm" value={nameDraft} onChange={e => setNameDraft(e.target.value)}
                    onBlur={saveName}
                    onKeyDown={e => { if (e.key === 'Enter') saveName(); if (e.key === 'Escape') setEditingName(false) }}
                    fontWeight={700} fontSize="13px" borderColor={C.pu}
                  />
                ) : (
                  <Text
                    fontSize="13px" fontWeight={700} color="#1a1a2e" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap"
                    cursor={ae ? 'text' : 'default'} title={ae ? 'Click to rename' : ''}
                    onClick={() => { if (ae) { setNameDraft(ae.name); setEditingName(true) } }}
                  >
                    {ae ? ae.name : envs.length ? 'Select an environment' : 'No environments yet'}
                  </Text>
                )}
              </Box>

              {ae && (
                inUse === ae.id ? (
                  <Button size="xs" variant="outline" borderColor="rgba(22,163,74,0.4)" color={C.green} bg="rgba(22,163,74,0.06)"
                    fontSize="11px" onClick={() => onUse(null)} title="Stop using this environment">
                    ✓ In use
                  </Button>
                ) : (
                  <Button size="xs" bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }} fontSize="11px" onClick={() => onUse(ae.id)}>
                    Use this environment
                  </Button>
                )
              )}
              {ae && onDuplicate && (
                <Button onClick={() => onDuplicate(ae.id)} size="xs" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal" fontSize="11px">
                  ⧉ Duplicate
                </Button>
              )}
              {ae && onExport && (
                <Button onClick={() => onExport(ae)} size="xs" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal" fontSize="11px">
                  ↓ Export
                </Button>
              )}
              {ae && (
                <IconButton aria-label={`Delete ${ae.name}`} title="Delete environment" icon={<span>🗑</span>}
                  onClick={() => onDelete(ae.id)} size="xs" variant="ghost" color="#94a3b8" _hover={{ color: C.red }} />
              )}
              <IconButton aria-label="Close" icon={<span>✕</span>} onClick={onClose} size="sm" variant="ghost" color="#94a3b8" fontSize="16px" />
            </Flex>

            {ae ? (
              <Box flex={1} overflowY="auto" p={4}>
                <Text fontSize="11px" color="#94a3b8" mb={3}>
                  {inUse === ae.id
                    ? 'In use — these variables apply to every request in every collection.'
                    : 'Not in use. Click "Use this environment" to apply these variables to your requests.'}
                  {' '}They override collection variables with the same name (an empty value here falls back to the collection's).
                </Text>
                <KeyValueEditor
                  rows={Array.isArray(ae.vars) && ae.vars.length ? ae.vars : [{ id: 'new', key: '', value: '', enabled: false }]}
                  onChange={vars => onUpdate(ae.id, vars)}
                  placeholder={['Variable', 'Value']}
                />
              </Box>
            ) : (
              <Flex flex={1} align="center" justify="center" direction="column" gap={2} color="#94a3b8" fontSize="12px" p={6} textAlign="center">
                <Box fontSize="32px">🌐</Box>
                <Text>Environments are sets of variables (baseUrl, token…) you can switch between — e.g. Dev, QA, Prod.</Text>
                <Text>Create one, or import a Postman environment.</Text>
              </Flex>
            )}
          </Box>
        </Flex>
      </ModalContent>
    </Modal>
  )
}
