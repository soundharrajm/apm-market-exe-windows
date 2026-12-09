import { useState } from 'react'
import { Box, Flex, Text, Button } from '@chakra-ui/react'
import { C } from '../constants.jsx'

// Shown instead of a blank page if something in the app fails to render.
// Collections, tabs and settings are saved, so "Reload app" is always safe.
export default function AppCrashScreen({ error, onRetry }) {
  const [show, setShow] = useState(false)
  return (
    <Flex h="100vh" align="center" justify="center" bg="#f8f8fc" p={6}>
      <Box maxW="640px" w="100%" bg="#fff" border={`1px solid ${C.border}`} borderRadius="12px" p={6} boxShadow="0 8px 30px rgba(0,0,0,0.06)">
        <Text fontSize="16px" fontWeight={700} color={C.text}>Something went wrong on this screen</Text>
        <Text fontSize="13px" color="#64748b" mt={1.5}>Your collections, tabs and settings are saved. Try again, or reload the app.</Text>
        <Text fontSize="12px" color={C.red} fontFamily={C.mono} mt={3} wordBreak="break-word">{String(error?.message || error)}</Text>
        <Flex gap={2} mt={4}>
          <Button size="sm" bg={C.pu} color="#fff" _hover={{ bg: C.pu2 }} onClick={onRetry}>Try again</Button>
          <Button size="sm" variant="outline" onClick={() => window.location.reload()}>Reload app</Button>
          <Button size="sm" variant="ghost" color="#94a3b8" ml="auto" onClick={() => setShow(v => !v)}>{show ? 'Hide' : 'Show'} details</Button>
        </Flex>
        {show && (
          <Box as="pre" mt={3} p={3} bg="#f8f8fc" borderRadius="6px" fontSize="10.5px" fontFamily={C.mono} color="#475569" maxH="240px" overflow="auto" whiteSpace="pre-wrap">
            {String(error?.stack || error)}
          </Box>
        )}
      </Box>
    </Flex>
  )
}
