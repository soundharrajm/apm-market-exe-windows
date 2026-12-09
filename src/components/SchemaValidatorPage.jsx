import { useState } from 'react'
import { Box, Flex, Text, Textarea, Button } from '@chakra-ui/react'
import { C } from '../constants.jsx'

// Compact, readable rendering of an actual value for error messages --
// truncates long strings/arrays/objects so one bad value doesn't produce
// an unreadable wall of text in the error list.
function fmtValue(v) {
  if (v === undefined) return '(missing)'
  const s = JSON.stringify(v)
  return s.length > 60 ? s.slice(0, 60) + '…' : s
}

// Validates `instance` against `schema`, returning a flat list of
// {path, expected, found} violations -- covers the most commonly used
// JSON Schema (draft-07) keywords: type, required, properties, items,
// enum, minimum/maximum, minLength/maxLength, pattern, minItems/maxItems,
// additionalProperties. Does NOT support $ref, allOf/anyOf/oneOf, or
// format validators -- those add substantial complexity for
// comparatively rare use in typical API response/request validation,
// so they're left out rather than half-implemented.
//
// Every violation carries the ACTUAL value found, not just a sentence
// describing the mismatch -- pinpointing which exact value is wrong (and
// what it needed to be instead) without having to parse prose.
function validateSchema(instance, schema, path = '') {
  const errors = []
  if (!schema || typeof schema !== 'object') return errors
  const here = path || '(root)'

  if (schema.type) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type]
    const actualType = instance === null ? 'null' : Array.isArray(instance) ? 'array' : typeof instance
    const normalizedActual = actualType === 'number' && Number.isInteger(instance) ? ['integer', 'number'] : [actualType]
    if (!types.some(t => normalizedActual.includes(t))) {
      errors.push({ path: here, expected: `type ${types.join(' | ')}`, found: `${actualType} — ${fmtValue(instance)}` })
      return errors // further keyword checks on a type-mismatched value wouldn't be meaningful
    }
  }

  if (schema.enum && !schema.enum.some(v => JSON.stringify(v) === JSON.stringify(instance))) {
    errors.push({ path: here, expected: `one of: ${schema.enum.map(v => JSON.stringify(v)).join(', ')}`, found: fmtValue(instance) })
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(instance)) {
    errors.push({ path: here, expected: fmtValue(schema.const), found: fmtValue(instance) })
  }

  if (typeof instance === 'number') {
    if (schema.minimum !== undefined && instance < schema.minimum) errors.push({ path: here, expected: `>= ${schema.minimum}`, found: fmtValue(instance) })
    if (schema.maximum !== undefined && instance > schema.maximum) errors.push({ path: here, expected: `<= ${schema.maximum}`, found: fmtValue(instance) })
    if (schema.exclusiveMinimum !== undefined && instance <= schema.exclusiveMinimum) errors.push({ path: here, expected: `> ${schema.exclusiveMinimum}`, found: fmtValue(instance) })
    if (schema.exclusiveMaximum !== undefined && instance >= schema.exclusiveMaximum) errors.push({ path: here, expected: `< ${schema.exclusiveMaximum}`, found: fmtValue(instance) })
  }

  if (typeof instance === 'string') {
    if (schema.minLength !== undefined && instance.length < schema.minLength) errors.push({ path: here, expected: `length >= ${schema.minLength}`, found: `length ${instance.length} — ${fmtValue(instance)}` })
    if (schema.maxLength !== undefined && instance.length > schema.maxLength) errors.push({ path: here, expected: `length <= ${schema.maxLength}`, found: `length ${instance.length} — ${fmtValue(instance)}` })
    if (schema.pattern) {
      try {
        if (!new RegExp(schema.pattern).test(instance)) errors.push({ path: here, expected: `match /${schema.pattern}/`, found: fmtValue(instance) })
      } catch { errors.push({ path: here, expected: 'a valid regex in the schema itself', found: `pattern: ${schema.pattern}` }) }
    }
  }

  if (Array.isArray(instance)) {
    if (schema.minItems !== undefined && instance.length < schema.minItems) errors.push({ path: here, expected: `>= ${schema.minItems} items`, found: `${instance.length} items` })
    if (schema.maxItems !== undefined && instance.length > schema.maxItems) errors.push({ path: here, expected: `<= ${schema.maxItems} items`, found: `${instance.length} items` })
    if (schema.uniqueItems) {
      const seen = new Set()
      instance.forEach((item, i) => {
        const key = JSON.stringify(item)
        if (seen.has(key)) errors.push({ path: `${path}[${i}]`, expected: 'a unique value (uniqueItems)', found: `duplicate of an earlier item — ${fmtValue(item)}` })
        seen.add(key)
      })
    }
    if (schema.items) instance.forEach((item, i) => errors.push(...validateSchema(item, schema.items, `${path}[${i}]`)))
  }

  // A schema with "properties" or "required" but no explicit "type" key
  // is IMPLICITLY expecting an object -- those two keywords only make
  // sense for one. Previously, if the actual instance turned out to be
  // an array (or any non-object) and there was no explicit type check to
  // catch that mismatch, the block below (gated behind "is this actually
  // a non-array object") would just silently skip both checks entirely
  // -- zero errors, a false "valid" result. Flagging that shape mismatch
  // explicitly here instead of letting it pass by accident.
  const looksLikeObjectSchema = schema.properties || schema.required
  const instanceIsPlainObject = instance !== null && typeof instance === 'object' && !Array.isArray(instance)
  if (looksLikeObjectSchema && !schema.type && !instanceIsPlainObject) {
    const actualType = instance === null ? 'null' : Array.isArray(instance) ? 'array' : typeof instance
    errors.push({ path: here, expected: 'an object (schema defines properties/required)', found: `${actualType} — ${fmtValue(instance)}` })
    return errors
  }

  if (instanceIsPlainObject) {
    if (schema.required) {
      schema.required.forEach(key => {
        if (!(key in instance)) errors.push({ path: path ? `${path}.${key}` : key, expected: 'property to be present', found: '(missing)' })
      })
    }
    if (schema.properties) {
      Object.entries(schema.properties).forEach(([key, subSchema]) => {
        if (key in instance) errors.push(...validateSchema(instance[key], subSchema, path ? `${path}.${key}` : key))
      })
    }
    if (schema.additionalProperties === false && schema.properties) {
      Object.keys(instance).forEach(key => {
        if (!(key in schema.properties)) errors.push({ path: path ? `${path}.${key}` : key, expected: 'not present (additionalProperties: false)', found: fmtValue(instance[key]) })
      })
    }
  }

  return errors
}

const PLACEHOLDER_SCHEMA = `{
  "type": "object",
  "required": ["id", "name"],
  "properties": {
    "id": { "type": "integer", "minimum": 1 },
    "name": { "type": "string", "minLength": 2 }
  }
}`
const PLACEHOLDER_INSTANCE = `{
  "id": 1,
  "name": "Example"
}`

export default function SchemaValidatorPage() {
  const [schemaText, setSchemaText] = useState(PLACEHOLDER_SCHEMA)
  const [instanceText, setInstanceText] = useState(PLACEHOLDER_INSTANCE)
  const [result, setResult] = useState(null) // null | { errors: [], schemaUnwrapped, instanceUnwrapped } | { parseError: string }

  // Some API response shapes wrap the actual payload in an envelope
  // like {"header": {...}, "data": {...}} -- the "header" is metadata
  // about the response/fetch itself, not part of the schema or instance
  // being validated at all. Previously this wasn't accounted for: the
  // real "type"/"properties"/"required" lived one level inside "data",
  // while the validator only ever checked the outer envelope's own keys
  // -- which don't exist there -- so it correctly (but unhelpfully)
  // found nothing to violate, no matter what changed inside "data".
  // Confirmed directly against real schema/instance pairs with this
  // exact shape. Unwraps independently for schema and instance (each
  // might or might not have this envelope), and only when "data" is
  // itself an object -- not e.g. a string field that happens to be named
  // "data" on an otherwise-unwrapped schema.
  const unwrapData = (parsed) => {
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.data && typeof parsed.data === 'object' && !Array.isArray(parsed.data)) {
      return { value: parsed.data, unwrapped: true }
    }
    return { value: parsed, unwrapped: false }
  }

  const runValidation = () => {
    let schema, instance
    try {
      schema = JSON.parse(schemaText)
    } catch (e) {
      setResult({ parseError: `Schema is not valid JSON: ${e.message}` })
      return
    }
    try {
      instance = JSON.parse(instanceText)
    } catch (e) {
      setResult({ parseError: `Instance is not valid JSON: ${e.message}` })
      return
    }
    const schemaUnwrap = unwrapData(schema)
    const instanceUnwrap = unwrapData(instance)
    setResult({
      errors: validateSchema(instanceUnwrap.value, schemaUnwrap.value),
      schemaUnwrapped: schemaUnwrap.unwrapped,
      instanceUnwrapped: instanceUnwrap.unwrapped,
    })
  }

  return (
    <Flex direction="column" flex={1} overflow="hidden">
      <Flex align="center" justify="space-between" px={4} py={2.5} borderBottom={`1px solid ${C.border}`} flexShrink={0} gap={3}>
        <Text fontSize="14px" fontWeight={700} color={C.text}>Schema Validator</Text>
        <Text fontSize="11px" color="#94a3b8" display={{ base: 'none', lg: 'block' }} textAlign="right">
          Supports: type, required, properties, items, enum, const, min/max, minLength/maxLength, pattern, minItems/maxItems, uniqueItems, additionalProperties.
          Not supported: $ref, allOf/anyOf/oneOf, format.
        </Text>
      </Flex>

      <Flex flex={1} overflow="hidden" direction={{ base: 'column', md: 'row' }} minH={0}>
        <Flex direction="column" flex={1} minW={0} minH={0} borderRight={{ base: 'none', md: `1px solid ${C.border}` }} borderBottom={{ base: `1px solid ${C.border}`, md: 'none' }} p={3} gap={2}>
          <Text fontSize="12px" fontWeight={700} color="#64748b">JSON Schema</Text>
          <Textarea
            value={schemaText} onChange={e => setSchemaText(e.target.value)}
            flex={1} fontFamily={C.mono} fontSize="12px" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border}
            resize="none" spellCheck={false}
          />
        </Flex>
        <Flex direction="column" flex={1} minW={0} minH={0} p={3} gap={2}>
          <Text fontSize="12px" fontWeight={700} color="#64748b">JSON Instance (the data to check)</Text>
          <Textarea
            value={instanceText} onChange={e => setInstanceText(e.target.value)}
            flex={1} fontFamily={C.mono} fontSize="12px" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border}
            resize="none" spellCheck={false}
          />
        </Flex>
      </Flex>

      <Flex align="center" gap={3} px={4} py={2.5} borderTop={`1px solid ${C.border}`} flexShrink={0}>
        <Button onClick={runValidation} bg={C.pu} color="#fff" fontWeight={700} size="sm" _hover={{ bg: C.pu2 }}>
          Validate
        </Button>
        {result?.parseError && (
          <Text fontSize="12px" color={C.red} fontWeight={600}>{result.parseError}</Text>
        )}
        {result && !result.parseError && (
          <Text fontSize="12px" fontWeight={700} color={result.errors.length === 0 ? C.green : C.red}>
            {result.errors.length === 0 ? '✓ Valid -- no violations found' : `✗ ${result.errors.length} violation${result.errors.length === 1 ? '' : 's'} found`}
          </Text>
        )}
        {result && !result.parseError && (result.schemaUnwrapped || result.instanceUnwrapped) && (
          <Text fontSize="11px" color="#94a3b8">
            ℹ Detected a "header"/"data" envelope in {[result.schemaUnwrapped && 'Schema', result.instanceUnwrapped && 'Instance'].filter(Boolean).join(' and ')} --
            validated using only the inner "data" object.
          </Text>
        )}
      </Flex>

      {result && !result.parseError && result.errors.length > 0 && (
        <Box flex="0 0 auto" maxH="240px" overflowY="auto" borderTop={`1px solid ${C.border}`} px={4} py={2}>
          <Flex gap={2} py={1} fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".04em">
            <Text w="180px" flexShrink={0}>Path</Text>
            <Text w="220px" flexShrink={0}>Expected</Text>
            <Text>Found</Text>
          </Flex>
          {result.errors.map((err, i) => (
            <Flex key={i} gap={2} py={1.5} fontSize="12px" borderTop={`1px solid ${C.border}`}>
              <Text fontFamily={C.mono} color={C.pu} fontWeight={700} w="180px" flexShrink={0} wordBreak="break-all">{err.path}</Text>
              <Text fontFamily={C.mono} color={C.green} w="220px" flexShrink={0} wordBreak="break-word">{err.expected}</Text>
              <Text fontFamily={C.mono} color={C.red} wordBreak="break-word">{err.found}</Text>
            </Flex>
          ))}
        </Box>
      )}
    </Flex>
  )
}
