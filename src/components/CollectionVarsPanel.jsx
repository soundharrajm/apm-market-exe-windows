import { useState } from 'react'
import {
  Modal, ModalOverlay, ModalContent, ModalHeader, ModalBody, ModalFooter, ModalCloseButton,
  Button, Text, Box,
} from '@chakra-ui/react'
import { C } from '../constants.jsx'
import KeyValueEditor from './KeyValueEditor.jsx'

// A collection's own variables (stored on the collection as { key: value }).
// This is where 🔗 Extract saves values (e.g. a token) when the collection's
// environment variables don't already define that name. Opened from the
// collection's ⋯ menu in the sidebar.
//
// props: collection, onSave(varsObject), onClose()
let rowId = 0
const toRows = (vars) => {
  const rows = Object.entries(vars || {}).map(([key, value]) => ({ id: `cv${++rowId}`, key, value: String(value ?? ''), enabled: true }))
  return rows.length ? rows : [{ id: `cv${++rowId}`, key: '', value: '', enabled: true }]
}
const toObject = (rows) => {
  const out = {}
  for (const r of rows) {
    const k = String(r.key || '').trim()
    if (k && r.enabled !== false) out[k] = String(r.value ?? '')
  }
  return out
}

export default function CollectionVarsPanel({ collection, onSave, onClose }) {
  const [rows, setRows] = useState(() => toRows(collection?.vars))
  const count = Object.keys(toObject(rows)).length
  return (
    <Modal isOpen onClose={onClose} isCentered size="3xl">
      <ModalOverlay bg="rgba(0,0,0,0.3)" />
      <ModalContent borderRadius="14px" maxH="80vh">
        <ModalHeader pb={1}>
          <Text fontSize="12px" fontWeight={500} color="#64748b">Collection variables</Text>
          <Text fontSize="17px" fontWeight={700} color="#1a1a2e">{collection?.name || 'Collection'}</Text>
        </ModalHeader>
        <ModalCloseButton />
        <ModalBody overflowY="auto">
          <Text fontSize="12px" color="#64748b" mb={3}>
            Values that belong to this collection. 🔗 Extract saves here when the collection's environment variables don't
            define that name — e.g. a token picked up from a login response. Untick a row to leave it out.
          </Text>
          <Box>
            <KeyValueEditor rows={rows} onChange={setRows} placeholder={['Variable', 'Value']} />
          </Box>
        </ModalBody>
        <ModalFooter gap={2}>
          <Text fontSize="11px" color="#94a3b8" mr="auto">{count} variable{count === 1 ? '' : 's'}</Text>
          <Button size="sm" variant="ghost" onClick={onClose}>Cancel</Button>
          <Button size="sm" bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }} onClick={() => { onSave(toObject(rows)); onClose() }}>Save</Button>
        </ModalFooter>
      </ModalContent>
    </Modal>
  )
}
