import { Box, Flex, Checkbox, Input, IconButton, Button } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { uid as makeId } from '../utils/helpers.js'
import VarInput from './VarInput.jsx'

// envVars / collectionVars (optional): {{variables}} in the fields show green (set) / red (not set)
export default function KeyValueEditor({ rows, onChange, placeholder = ['Key', 'Value'], envVars, collectionVars }) {
  const update = (id, field, val) => onChange(rows.map(r => r.id === id ? { ...r, [field]: val } : r))
  const add    = () => onChange([...rows, { id: makeId(), key: '', value: '', enabled: false }])
  const remove = (id) => onChange(rows.filter(r => r.id !== id))

  return (
    <Box flexShrink={0}>
      {rows.map(row => (
        <Flex key={row.id} gap={1.5} mb={1.5} align="center">
          <Checkbox
            isChecked={row.enabled}
            onChange={e => update(row.id, 'enabled', e.target.checked)}
            colorScheme="brand"
            flexShrink={0}
          />
          <VarInput envVars={envVars} collectionVars={collectionVars}
            value={row.key}
            onChange={e => {
              // one update: two back-to-back updates both started from the same old rows,
              // so the second one could wipe the letter just typed
              const v = e.target.value
              onChange(rows.map(r => (r.id === row.id ? { ...r, key: v, enabled: v && !r.enabled ? true : r.enabled } : r)))
            }}
            placeholder={placeholder[0]}
            flex={1}
            size="sm"
            fontFamily={C.mono}
            fontSize="12px"
            borderRadius="7px"
            borderWidth="1.5px"
            borderColor={C.border}
          />
          <VarInput envVars={envVars} collectionVars={collectionVars}
            value={row.value}
            onChange={e => update(row.id, 'value', e.target.value)}
            placeholder={placeholder[1]}
            flex={2}
            size="sm"
            fontFamily={C.mono}
            fontSize="12px"
            borderRadius="7px"
            borderWidth="1.5px"
            borderColor={C.border}
          />
          <IconButton
            aria-label="Remove row"
            icon={<span>✕</span>}
            onClick={() => remove(row.id)}
            size="xs"
            w="24px"
            h="24px"
            border="none"
            bg="rgba(220,38,38,0.08)"
            color={C.red}
            fontSize="12px"
            _hover={{ bg: 'rgba(220,38,38,0.15)' }}
          />
        </Flex>
      ))}
      <Button onClick={add} variant="ghost" size="xs" color="#94a3b8" fontWeight="normal" px={0} h="auto" py={1}>
        + Add row
      </Button>
    </Box>
  )
}
