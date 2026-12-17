import { Box, Flex, Text, Input, IconButton, Button, Code } from '@chakra-ui/react'
import { C } from '../constants.jsx'

// Lets the user configure rules that pull values out of THIS request's response
// (once it's run inside a Collection Runner sequence) into {{variables}} that
// later requests in the same run can reference. Stored on the request itself
// (request.extract) so it's saved with the collection, not lost when a modal closes.
export default function ExtractEditor({ extract, onChange }) {
  const rules = extract || []

  const updateRule = (idx, field, val) => {
    const next = [...rules]
    next[idx] = { ...next[idx], [field]: val }
    onChange(next)
  }
  const addRule    = () => onChange([...rules, { path: '', varName: '' }])
  const removeRule = (idx) => onChange(rules.filter((_, i) => i !== idx))

  return (
    <Box>
      <Box mb={3.5}>
        <Text fontSize="13px" fontWeight={700} color="#1a1a2e" mb={1}>
          🔗 Extract values from this response
        </Text>
        <Text fontSize="12px" color="#94a3b8" lineHeight={1.5}>
          After every successful <b>Send</b> (and in the <b>Collection Runner</b>), pull a value out of the JSON
          response into a variable — then use <Code fontFamily={C.mono} bg="#f1f5f9" px={1.25} borderRadius="4px">{'{{varName}}'}</Code> anywhere
          (URL, headers, body, Bearer Token, the player's licence headers). It's saved in the environment when the
          environment has that variable (so every collection using it shares the value), otherwise in this collection.
        </Text>
      </Box>

      {rules.length === 0 && (
        <Box textAlign="center" color="#cbd5e1" bg="#fafafa" border={`1.5px dashed ${C.border}`} borderRadius="10px" py={5} px={4} mb={3}>
          <Box fontSize="24px" mb={1.5}>🔗</Box>
          <Text fontSize="12px">No extraction rules yet — add one below</Text>
        </Box>
      )}

      <Flex direction="column" gap={2.5} mb={3}>
        {rules.map((rule, idx) => (
          <Flex key={idx} gap={2} align="center" p={2.5} bg="#f8f8fc" border={`1px solid ${C.border}`} borderRadius="10px">
            <Box flex={1}>
              <Text fontSize="10px" fontWeight={700} color="#94a3b8" mb={1} textTransform="uppercase" letterSpacing=".04em">JSON Path</Text>
              <Input
                value={rule.path}
                onChange={e => updateRule(idx, 'path', e.target.value)}
                placeholder="e.g. access_token or data.user.id"
                bg="#fff" borderWidth="1.5px" borderColor={C.border} fontFamily={C.mono} fontSize="13px"
              />
            </Box>
            <Text fontSize="18px" color="#cbd5e1" mt={4} flexShrink={0}>→</Text>
            <Box flex={1}>
              <Text fontSize="10px" fontWeight={700} color={C.pu} mb={1} textTransform="uppercase" letterSpacing=".04em">Variable Name</Text>
              <Input
                value={rule.varName}
                onChange={e => updateRule(idx, 'varName', e.target.value)}
                placeholder="e.g. token"
                bg="#fff" borderWidth="1.5px" borderColor={C.border} fontFamily={C.mono} fontSize="13px" color={C.pu} fontWeight={600}
              />
            </Box>
            <IconButton
              aria-label="Remove rule"
              icon={<span>✕</span>}
              onClick={() => removeRule(idx)}
              mt={4} flexShrink={0}
              borderRadius="8px" border={`1px solid ${C.border}`} bg="#fff" color="#94a3b8"
            />
          </Flex>
        ))}
      </Flex>

      <Button
        onClick={addRule}
        borderWidth="1.5px" borderColor={C.pu} bg="rgba(124,106,247,0.06)" color={C.pu}
        fontSize="12px" fontWeight={700} size="sm"
      >
        + Add extraction rule
      </Button>

      {rules.some(r => r.varName) && (
        <Box mt={4} p={3} bg="rgba(22,163,74,0.05)" border="1px solid rgba(22,163,74,0.2)" borderRadius="10px">
          <Text fontSize="11px" fontWeight={700} color={C.green} mb={1.5}>Available in later requests this run:</Text>
          <Flex gap={1.5} wrap="wrap">
            {rules.filter(r => r.varName).map((r, i) => (
              <Text key={i} as="span" fontSize="11px" fontFamily={C.mono} bg="#fff" border="1px solid rgba(22,163,74,0.3)" borderRadius="5px" px={2} py={0.5} color={C.green}>
                {`{{${r.varName}}}`}
              </Text>
            ))}
          </Flex>
        </Box>
      )}
    </Box>
  )
}
