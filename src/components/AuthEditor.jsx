import { useState } from 'react'
import {
  Box, Flex, Text, Input, Button, IconButton,
  Popover, PopoverTrigger, PopoverContent, PopoverBody, PopoverArrow, useDisclosure,
  Select,
} from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { lookupVar } from '../utils/helpers.js'

const inpProps = {
  bg: '#fff', borderWidth: '1.5px', borderColor: C.border, borderRadius: '8px',
  fontSize: '13px', color: '#1a1a2e', fontFamily: C.mono,
}

function BearerInput({ value, onChange, envVars, collectionVars, onUpdateCollectionVar }) {
  const [show, setShow] = useState(true)
  const [editMode, setEditMode] = useState(false)   // true = show raw editable input instead of the chip
  const [draftVal, setDraftVal] = useState('')
  const { isOpen, onOpen, onClose } = useDisclosure()

  // If the field is a single {{varName}} reference, check whether it currently
  // resolves to a real value (green) or not (red) — and let the user view/edit
  // that value directly, without digging through Collection Variables elsewhere.
  const varMatch = (value || '').trim().match(/^\{\{\s*([^{}]+?)\s*\}\}$/)
  const varName  = varMatch ? varMatch[1] : null
  const resolvedValue = varName ? lookupVar(varName, envVars, collectionVars) : undefined
  const hasValue = varName ? resolvedValue !== undefined && resolvedValue !== '' : null // null = not a variable at all

  const dotColor = hasValue === null ? 'transparent' : (hasValue ? C.green : C.red)
  const showChip = varName && !editMode

  const openPopover = () => {
    setDraftVal(resolvedValue ?? '')
    onOpen()
  }
  const saveDraft = () => {
    if (varName) onUpdateCollectionVar?.(varName, draftVal)
    onClose()
  }

  if (showChip) {
    return (
      <Flex {...inpProps} align="center" gap={2} cursor="text">
        <Popover isOpen={isOpen} onClose={onClose} placement="bottom-start">
          <PopoverTrigger>
            <Button
              onClick={openPopover}
              title={hasValue ? `Click to view/edit — currently: ${resolvedValue}` : `Click to set a value for {{${varName}}}`}
              size="sm" borderRadius="6px" fontFamily={C.mono} fontSize="13px" fontWeight={600}
              borderWidth="1.5px" borderColor={hasValue ? 'rgba(22,163,74,0.35)' : 'rgba(220,38,38,0.35)'}
              bg={hasValue ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.08)'}
              color={hasValue ? C.green : C.red}
              leftIcon={<Box as="span" w="7px" h="7px" borderRadius="50%" bg={dotColor} flexShrink={0} />}
            >
              {`{{${varName}}}`}
            </Button>
          </PopoverTrigger>
          <PopoverContent w="340px" borderWidth="1.5px" borderColor={C.border} borderRadius="10px" boxShadow="0 8px 24px rgba(0,0,0,0.12)">
            <PopoverArrow />
            <PopoverBody p={3.5}>
              <Flex align="center" gap={1.5} mb={2}>
                <Box w="8px" h="8px" borderRadius="50%" bg={dotColor} flexShrink={0} />
                <Text fontSize="12px" fontWeight={700} color="#1a1a2e">{`{{${varName}}}`}</Text>
                <Text fontSize="11px" color={hasValue ? C.green : C.red} ml="auto">
                  {hasValue ? 'Has a value' : 'No value yet'}
                </Text>
              </Flex>
              <Text fontSize="11px" color="#94a3b8" mb={2} lineHeight={1.4}>
                {hasValue
                  ? 'Update this collection variable\u2019s value below, or leave it \u2014 it also updates automatically the next time a chained request captures it.'
                  : 'This variable has no value yet. Set one manually below, or run this request\u2019s source request in the Collection Runner with a 🔗 Extract rule targeting this name.'}
              </Text>
              <Input
                autoFocus
                value={draftVal}
                onChange={e => setDraftVal(e.target.value)}
                onKeyDown={e => { if (e.key === 'Enter') saveDraft(); if (e.key === 'Escape') onClose() }}
                placeholder="Value"
                fontFamily={C.mono} fontSize="12px" borderWidth="1.5px" borderColor={C.border} mb={2.5}
              />
              <Flex gap={1.5} justify="flex-end">
                <Button onClick={onClose} size="xs" variant="outline" borderColor={C.border} color="#64748b" fontWeight="normal">Cancel</Button>
                <Button onClick={saveDraft} size="xs" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }}>Save</Button>
              </Flex>
            </PopoverBody>
          </PopoverContent>
        </Popover>
        <Box flex={1} />
        <IconButton
          aria-label="Edit this field's raw value"
          icon={<span>✎</span>}
          onClick={() => setEditMode(true)}
          size="xs" variant="ghost" color="#94a3b8" flexShrink={0}
        />
      </Flex>
    )
  }

  return (
    <Box position="relative">
      <Input
        type={show ? 'text' : 'password'}
        value={value}
        onChange={e => onChange(e.target.value)}
        onBlur={() => setEditMode(false)}   // revert to chip display if it's a bare {{var}} again
        autoFocus={editMode}
        placeholder="Bearer token"
        {...inpProps}
        pr="36px"
      />
      <IconButton
        aria-label={show ? 'Hide token' : 'Show token'}
        icon={<span>{show ? '🙈' : '👁'}</span>}
        onClick={() => setShow(v => !v)}
        position="absolute" right="4px" top="50%" transform="translateY(-50%)"
        size="sm" variant="ghost" color="#94a3b8"
      />
    </Box>
  )
}

export default function AuthEditor({ auth, onChange, envVars, collectionVars, onUpdateCollectionVar }) {
  const set = (k, v) => onChange({ ...auth, [k]: v })

  return (
    <Box>
      <Flex gap={2} mb={3} wrap="wrap">
        {[['none','None'], ['bearer','Bearer Token'], ['basic','Basic Auth'], ['apikey','API Key']].map(([t, label]) => (
          <Button
            key={t} onClick={() => set('type', t)} size="xs" fontWeight={600}
            borderWidth={auth.type === t ? '1.5px' : '1px'}
            borderColor={auth.type === t ? C.pu : C.border}
            bg={auth.type === t ? 'rgba(124,106,247,0.08)' : '#fff'}
            color={auth.type === t ? C.pu : '#64748b'}
          >
            {label}
          </Button>
        ))}
      </Flex>

      {auth.type === 'bearer' && (
        <BearerInput
          value={auth.token}
          onChange={v => set('token', v)}
          envVars={envVars}
          collectionVars={collectionVars}
          onUpdateCollectionVar={onUpdateCollectionVar}
        />
      )}

      {auth.type === 'basic' && (
        <Flex gap={2}>
          <Input value={auth.username} onChange={e => set('username', e.target.value)} placeholder="Username" flex={1} {...inpProps} />
          <Input type="password" value={auth.password} onChange={e => set('password', e.target.value)} placeholder="Password" flex={1} {...inpProps} />
        </Flex>
      )}

      {auth.type === 'apikey' && (
        <Flex gap={2} align="center">
          <Input value={auth.key}   onChange={e => set('key',   e.target.value)} placeholder="Key"   flex={1} {...inpProps} />
          <Input value={auth.value} onChange={e => set('value', e.target.value)} placeholder="Value" flex={2} {...inpProps} />
          <Select value={auth.in} onChange={e => set('in', e.target.value)} bg="#fff" borderWidth="1.5px" borderColor={C.border} fontSize="12px" color="#1a1a2e" w="auto">
            <option value="header">Header</option>
            <option value="query">Query</option>
          </Select>
        </Flex>
      )}
    </Box>
  )
}
