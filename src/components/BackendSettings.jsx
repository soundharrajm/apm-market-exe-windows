import { useState } from 'react'
import {
  Modal, ModalOverlay, ModalContent, Box, Flex, Text, Input, Button, IconButton,
} from '@chakra-ui/react'
import { C } from '../constants.jsx'

export default function BackendSettings({ onClose, onSaved }) {
  const envUrl   = import.meta.env.VITE_API_URL || ''
  const savedUrl = localStorage.getItem('apiforge_backend_url') || ''

  const [url,     setUrl]     = useState(savedUrl || envUrl)
  const [status,  setStatus]  = useState(null)
  const [testing, setTesting] = useState(false)
  const isUsingEnv = !savedUrl && !!envUrl

  const test = async () => {
    setTesting(true); setStatus(null)
    try {
      const r = await fetch((url || envUrl) + '/health', { signal: AbortSignal.timeout(5000) })
      const d = await r.json()
      setStatus({ ok: true, msg: 'Connected ✓  (' + (d.runtime || 'ok') + ')' })
    } catch (e) {
      setStatus({ ok: false, msg: 'Failed: ' + e.message })
    } finally { setTesting(false) }
  }

  const save = () => {
    const c = (url || envUrl).replace(/\/$/, '')
    localStorage.setItem('apiforge_backend_url', c)
    if (onSaved) onSaved()
    onClose()
  }

  const reset = () => {
    localStorage.removeItem('apiforge_backend_url')
    setUrl(envUrl)
    setStatus(null)
  }

  return (
    <Modal isOpen onClose={onClose} isCentered>
      <ModalOverlay bg="rgba(0,0,0,0.3)" />
      <ModalContent maxW="500px" borderRadius="14px" border={`1px solid ${C.border}`} p={7}>

        <Flex align="center" justify="space-between" mb={5}>
          <Flex align="center" gap={2.5}>
            <Flex w="34px" h="34px" borderRadius="9px" bg="rgba(124,106,247,0.1)" border="1px solid rgba(124,106,247,0.2)" align="center" justify="center" fontSize="17px">🔗</Flex>
            <Box>
              <Text fontSize="14px" fontWeight={700} color="#1a1a2e">Backend URL</Text>
              <Text fontSize="11px" color="#94a3b8">Your APIforge backend on Vercel</Text>
            </Box>
          </Flex>
          <IconButton aria-label="Close" icon={<span>✕</span>} onClick={onClose} size="sm" borderRadius="7px" border={`1px solid ${C.border}`} bg="#f8f8fc" color="#94a3b8" />
        </Flex>

        <Flex align="center" justify="space-between" mb={1.5}>
          <Text fontSize="11px" color="#94a3b8" fontWeight={600} textTransform="uppercase" letterSpacing=".06em">Backend URL</Text>
          {isUsingEnv && <Text fontSize="10px" color={C.green} bg="rgba(22,163,74,0.08)" border="1px solid rgba(22,163,74,0.2)" borderRadius="4px" px={1.75}>From Vercel env</Text>}
          {!isUsingEnv && savedUrl && <Button onClick={reset} variant="link" size="xs" color="#94a3b8" fontWeight="normal">↩ Reset to env default</Button>}
        </Flex>

        <Input
          value={url} onChange={e => setUrl(e.target.value)}
          placeholder={envUrl || 'https://your-backend.vercel.app'}
          bg="#f8f8fc" borderWidth="1.5px" borderColor={isUsingEnv ? 'rgba(22,163,74,0.3)' : C.border}
          borderRadius="9px" fontSize="13px" fontFamily={C.mono} mb={2.5}
        />

        {isUsingEnv && <Text fontSize="11px" color="#94a3b8" mb={2}>Using Vercel environment variable. Edit above to override.</Text>}

        {status && (
          <Box mb={2.5} px={3} py={2} borderRadius="8px" fontSize="12px" fontFamily={C.mono}
            bg={status.ok ? 'rgba(22,163,74,0.08)' : 'rgba(220,38,38,0.08)'}
            border={`1px solid ${status.ok ? 'rgba(22,163,74,0.25)' : 'rgba(220,38,38,0.25)'}`}
            color={status.ok ? C.green : C.red}>
            {status.msg}
          </Box>
        )}

        <Text fontSize="11px" color="#94a3b8" mb={4.5} lineHeight={1.6}>
          Deploy the backend to Vercel and paste its URL here.<br />
          Example: <Text as="span" color={C.pu} fontFamily={C.mono}>https://apiforge-backend-xxx.vercel.app</Text>
        </Text>

        <Flex gap={2}>
          <Button onClick={test} isDisabled={testing || !url.trim()} flex={1} variant="outline" borderColor={C.border} bg="#f8f8fc" color="#64748b" fontSize="12px">
            {testing ? '⏳ Testing…' : '🔌 Test Connection'}
          </Button>
          <Button onClick={save} isDisabled={!url.trim()} flex={1} bg={C.pu} color="#fff" fontSize="13px" _hover={{ bg: C.pu2 }}>
            Save & Connect
          </Button>
        </Flex>
      </ModalContent>
    </Modal>
  )
}
