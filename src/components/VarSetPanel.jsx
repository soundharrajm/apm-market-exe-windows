import { useState, useEffect } from 'react'
import {
  Modal, ModalOverlay, ModalContent, Box, Flex, Text, IconButton, Button, Input, Select,
} from '@chakra-ui/react'
import { C } from '../constants.jsx'
import KeyValueEditor from './KeyValueEditor.jsx'
import EditableText from './EditableText.jsx'

// Variable Sets manager. A variable set is a named group of variables
// (baseUrl, token…) saved separately from environments and collections.
// A collection can OPTIONALLY pick one set (the "Variable Set" button under
// its name in the sidebar); its values then override that collection's own variables
// (an empty value falls back to the collection's). No set = collection
// variables only.
//
// Props:
//   sets, selected, onSelect(id)
//   usedBy(id) -> [collection names]
//   onUpdate(id, vars), onRename(id, name), onAdd(), onDuplicate(id),
//   onDelete(id), onExport(set), onImport(), onClose()
//   collections, onAssign(colId, setId|null)   -- "Use on collections" (optional)
//
// Shown to people as "Environment variables" (Concept A): fixed settings
// like URLs, headers, username, password. Run-time values such as tokens
// come from a request's Extract tab and are not managed here.
export default function VarSetPanel({
  sets, selected, onSelect, usedBy,
  onUpdate, onRename, onAdd, onDuplicate, onDelete, onExport, onImport, onClose,
  collections = [], onAssign,
}) {
  const cur = sets.find(s => s.id === selected) || null
  const [editingName, setEditingName] = useState(false)
  const [nameDraft, setNameDraft] = useState('')
  const [filter, setFilter] = useState('')
  const [listEditId, setListEditId] = useState(null)   // set being renamed in the left list
  useEffect(() => { setEditingName(false) }, [selected])

  const varCount = (s) => (s.vars || []).filter(v => v.key).length
  const startRename = () => { if (cur) { setNameDraft(cur.name); setEditingName(true) } }
  const saveName = () => {
    const n = nameDraft.trim()
    if (cur && n && n !== cur.name) onRename(cur.id, n)
    setEditingName(false)
  }
  const shown = sets.filter(s => !filter.trim() || s.name.toLowerCase().includes(filter.trim().toLowerCase()))
  const users = cur ? usedBy(cur.id) : []

  return (
    <Modal isOpen onClose={onClose} isCentered size="4xl">
      <ModalOverlay bg="rgba(0,0,0,0.3)" />
      <ModalContent maxW="980px" h="84vh" borderRadius="14px" border={`1px solid ${C.border}`} overflow="hidden">
        <Flex h="100%">
          {/* ── Left: list of sets ── */}
          <Box w="270px" borderRight="1px solid #23264A" display="flex" flexDirection="column" bg="#13152A" color="#E7E8F3">
            <Flex px={3.5} py={3} borderBottom="1px solid #23264A" align="center" justify="space-between">
              <Text fontSize="11px" fontWeight={700} color="#8C91B5" letterSpacing=".08em" textTransform="uppercase">Environment variables · {sets.length}</Text>
            </Flex>
            {onImport && (
              <Box px={3} pt={3}>
                <Box as="button" type="button" onClick={onImport} w="100%" py={3.5} px={3} borderRadius="12px" borderWidth="1.5px" borderStyle="dashed" borderColor="#3A3F66"
                  bg="#171A31" display="flex" flexDirection="column" alignItems="center" gap={1} _hover={{ borderColor: C.pu }} transition="border-color .12s"
                  title="Import a Postman environment (.json / .yaml)">
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke={C.pu} strokeWidth="2" strokeLinecap="round" aria-hidden="true"><path d="M12 16V4M7 9l5-5 5 5M4 20h16" /></svg>
                  <Text fontSize="12px" fontWeight={700} color="#fff">Import Postman environment</Text>
                  <Text fontSize="10.5px" color="#8C91B5">.json / .yaml file</Text>
                </Box>
              </Box>
            )}
            {sets.length > 6 && (
              <Box px={2.5} pt={2}>
                <Input size="xs" borderRadius="6px" placeholder="Search…" value={filter} onChange={e => setFilter(e.target.value)}
                  bg="#1A1D33" borderColor="#2A2E4A" color="#E7E8F3" _placeholder={{ color: '#8C91B5' }} />
              </Box>
            )}
            <Box flex={1} overflowY="auto" py={1}>
              {shown.map(s => {
                const isSel = selected === s.id
                const n = usedBy(s.id).length
                return (
                  <Flex key={s.id} onClick={() => onSelect(s.id)} px={3.5} py={2} cursor="pointer" direction="column"
                    mx={2} my={0.5} borderRadius="10px"
                    bg={isSel ? 'rgba(124,106,247,0.24)' : 'transparent'}
                    boxShadow={isSel ? 'inset 0 0 0 1px rgba(124,106,247,0.5)' : 'none'}
                    _hover={{ bg: isSel ? 'rgba(124,106,247,0.28)' : 'rgba(255,255,255,0.05)' }}>
                    <Flex align="center" gap={1} role="group" minW={0}>
                      <EditableText
                        value={s.name}
                        onSave={name => onRename(s.id, name)}
                        editing={listEditId === s.id ? true : undefined}
                        onEditingChange={v => { if (!v) setListEditId(null) }}
                        textProps={{ flex: 1, minW: 0, fontSize: '13px', color: isSel ? '#fff' : '#E7E8F3', fontWeight: isSel ? 700 : 500 }}
                      />
                      {listEditId !== s.id && (
                        <IconButton aria-label={`Rename ${s.name}`} title="Rename" icon={<span>✎</span>}
                          onClick={e => { e.stopPropagation(); setListEditId(s.id) }}
                          size="xs" variant="ghost" minW="18px" w="18px" h="18px" fontSize="11px" color="#8C91B5"
                          opacity={0} _groupHover={{ opacity: 1 }} _focus={{ opacity: 1 }} _hover={{ color: '#fff', bg: 'transparent' }} />
                      )}
                    </Flex>
                    <Flex align="center" gap={2} mt={0.5}>
                      <Text fontSize="10.5px" color="#8C91B5">{varCount(s)} variable{varCount(s) === 1 ? '' : 's'}</Text>
                      <Text fontSize="10px" px={1.75} borderRadius="10px" bg={n ? 'rgba(52,211,153,0.14)' : '#23264A'} color={n ? '#34D399' : '#8C91B5'}>
                        {n ? `${n} collection${n === 1 ? '' : 's'}` : 'unused'}
                      </Text>
                    </Flex>
                  </Flex>
                )
              })}
              {!sets.length && (
                <Text px={3.5} py={3} fontSize="11px" color="#8C91B5">No environment variables yet.</Text>
              )}
              {filter.trim() && sets.length > 0 && !shown.length && (
                <Text px={3.5} py={2} fontSize="11px" color="#8C91B5">Nothing matches "{filter}"</Text>
              )}
            </Box>
            <Box p={2.5} borderTop="1px solid #23264A">
              <Button onClick={onAdd} w="100%" size="sm" variant="outline" borderStyle="dashed" borderWidth="1.5px"
                borderColor="#2A2E4A" color="#8C91B5" fontSize="12px" fontWeight="normal" _hover={{ color: '#fff', borderColor: '#8C91B5', bg: 'rgba(255,255,255,0.04)' }}>
                + New environment variables
              </Button>
            </Box>
          </Box>

          {/* ── Right: selected set ── */}
          <Box flex={1} display="flex" flexDirection="column" minW={0}>
            <Flex px={4} py={2.5} borderBottom={`1px solid ${C.border}`} align="center" gap={2}>
              <Box flex={1} minW={0}>
                {cur && editingName ? (
                  <Input autoFocus size="sm" value={nameDraft} onChange={e => setNameDraft(e.target.value)} onBlur={saveName}
                    onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') saveName(); if (e.key === 'Escape') setEditingName(false) }}
                    onFocus={e => e.target.select()}
                    fontWeight={700} fontSize="13px" borderColor={C.pu} />
                ) : (
                  <Flex align="center" gap={1.5} minW={0}>
                    <Text fontSize="13px" fontWeight={700} color="#1a1a2e" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap"
                      cursor={cur ? 'text' : 'default'} title={cur ? 'Click to rename' : ''}
                      onClick={startRename}>
                      {cur ? cur.name : sets.length ? 'Select environment variables' : 'Environment variables'}
                    </Text>
                    {cur && (
                      <Button onClick={startRename} size="xs" variant="ghost" color="#94a3b8" fontWeight="normal" fontSize="11px"
                        flexShrink={0} px={1.5} _hover={{ color: C.pu, bg: 'rgba(124,106,247,0.08)' }} title="Rename">
                        ✎ Rename
                      </Button>
                    )}
                  </Flex>
                )}
              </Box>
              {cur && onDuplicate && (
                <Button onClick={() => onDuplicate(cur.id)} size="xs" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal" fontSize="11px">
                  ⧉ Duplicate
                </Button>
              )}
              {cur && onExport && (
                <Button onClick={() => onExport(cur)} size="xs" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal" fontSize="11px">
                  ↓ Export
                </Button>
              )}
              {cur && (
                <IconButton aria-label={`Delete ${cur.name}`} title="Delete" icon={<span>🗑</span>}
                  onClick={() => onDelete(cur.id)} size="xs" variant="ghost" color="#94a3b8" _hover={{ color: C.red }} />
              )}
              <IconButton aria-label="Close" icon={<span>✕</span>} onClick={onClose} size="sm" variant="ghost" color="#94a3b8" fontSize="16px" />
            </Flex>

            {cur ? (
              <Box flex={1} overflowY="auto" p={4}>
                <Text fontSize="12px" color="#64748b" mb={3}>
                  Fixed settings — URLs, headers, username, password — used in requests as <Text as="span" fontFamily={C.mono} color="#4335C2" bg="#EEEBFF" borderRadius="4px" px={1}>{'{{name}}'}</Text>.
                  They override the collection's own variables with the same name; an empty value falls back to the collection's.
                </Text>
                <KeyValueEditor
                  rows={Array.isArray(cur.vars) && cur.vars.length ? cur.vars : [{ id: 'new', key: '', value: '', enabled: false }]}
                  onChange={vars => onUpdate(cur.id, vars)}
                  placeholder={['Variable', 'Value']}
                />

                {/* Use on collections: pick environment variables for every collection in one place */}
                {onAssign && collections.length > 0 && (
                  <Box mt={6} borderWidth="1px" borderColor={C.border} borderRadius="12px" overflow="hidden">
                    <Box px={4} py={3} borderBottom={`1px solid ${C.border}`} bg="#fafafe">
                      <Text fontSize="13px" fontWeight={700} color="#1a1a2e">Use on collections</Text>
                      <Text fontSize="11px" color="#64748b">Each collection uses one set. Its ▾ in the sidebar turns green once one is chosen.</Text>
                    </Box>
                    <Box maxH="300px" overflowY="auto">
                      {collections.map(col => (
                        <Flex key={col.id} align="center" gap={3} px={4} py={2} borderTop={`1px solid ${C.border}`} _first={{ borderTop: 'none' }} wrap="wrap">
                          <Box w="9px" h="9px" borderRadius="50%" bg={col.varSetId ? '#10b981' : '#f87171'} flexShrink={0} />
                          <Text flex="1 1 180px" fontSize="13px" fontWeight={500} color="#1a1a2e" noOfLines={1}>{col.name || 'Untitled collection'}</Text>
                          <Select size="sm" w="240px" borderRadius="8px" fontSize="12px" value={col.varSetId || ''}
                            aria-label={`Environment variables for ${col.name}`}
                            onChange={e => onAssign(col.id, e.target.value || null)}>
                            <option value="">None</option>
                            {sets.map(x => <option key={x.id} value={x.id}>{x.name}</option>)}
                          </Select>
                        </Flex>
                      ))}
                    </Box>
                  </Box>
                )}
              </Box>
            ) : (
              <Flex flex={1} align="center" justify="center" direction="column" gap={2} color="#94a3b8" fontSize="12px" p={6} textAlign="center">
                <Text>Environment variables are fixed settings — baseUrl, headers, username, password — e.g. "Sony Dev", "Sony Prod".</Text>
                <Text>Create one or import a Postman environment, then choose it for any collection (optional).</Text>
              </Flex>
            )}
          </Box>
        </Flex>
      </ModalContent>
    </Modal>
  )
}
