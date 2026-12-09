import { useState } from 'react'
import {
  Modal, ModalOverlay, ModalContent, Box, Flex, Text, Textarea, Button, IconButton, Switch,
} from '@chakra-ui/react'
import { C } from '../constants.jsx'

export default function IdExtractor({ onClose }) {
  const [input,    setInput]    = useState('')
  const [output,   setOutput]   = useState('')
  const [copied,   setCopied]   = useState(false)
  const [format,   setFormat]   = useState('quoted') // quoted | plain | csv
  const [quoteIds, setQuoteIds] = useState(false)
  // 'smart' pulls the meaningful ID/value out of each line (filename,
  // structured ID, last colon segment, etc.) -- 'whole' keeps every line
  // completely verbatim, just formatted/quoted. Which one's wanted
  // genuinely depends on the input: sometimes "urn:package:telco:tv:X"
  // means "I only want X", other times it means "I want this exact
  // string, quoted" -- no single fixed strategy can guess that correctly
  // for every case, so it's an explicit choice instead.
  const [extractMode, setExtractMode] = useState('smart')
  // counts from the last Extract: values found, unique, duplicates dropped
  const [stats, setStats] = useState(null)
  const inputLines = input.split('\n').filter(l => l.trim()).length

  const EXT = 'mp4|mkv|mov|avi|ts|m4v|wmv|flv|webm|mxf|mts|mpg|mpeg|pdf|jpg|png|mp3|wav|xml|json|srt|vtt|m3u8|csv|txt'
  const FILENAME_PATTERN = new RegExp(`[^\\\\/\\n\\r]+\\.(?:${EXT})`, 'i')
  // Structured ID patterns — specific enough to safely search for anywhere in a line
  const STRUCTURED_ID_PATTERNS = [
    // UUID — greedily extends to include any trailing -segment(s), so compound
    // IDs like "UUID-1783407851690" (content_key style: uuid + dash + timestamp)
    // are captured whole instead of splitting into a bare UUID + a separate duplicate.
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?:-[A-Za-z0-9]+)*/gi,
    /\b[0-9a-f]{24}\b/gi,      // MongoDB ObjectId
    /\b[0-9a-f]{16}\b/gi,      // hex 16
  ]
  // Signals the line is JSON/key-value/URL-like rather than a plain title/sentence —
  // only THEN is it safe to hunt for a generic token inside it (e.g. pull "abc-123"
  // out of {"id":"abc-123"}). Without this check, ordinary titles like "Episode 3 -
  // The Return" would get fragmented into "Episode" + "Return" as false-positive IDs.
  const LOOKS_STRUCTURED = /[{}:="]/
  const GENERIC_TOKEN    = /\b[A-Za-z0-9_-]{6,}\b/g
  // A line that IS just one bare token by itself (no spaces) — safe to treat as an ID
  const BARE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{6,}$/
  // A line that's entirely colon-separated segments with no spaces (e.g.
  // "urn:package:telco:tv:varnamplus") -- the LAST segment is what's
  // actually wanted, with NO length restriction on it. Checked before
  // the generic length-gated token search below, which was both leaking
  // a repeated common prefix through (e.g. "package", appearing
  // identically in every line, happened to be >=6 characters so it
  // matched) AND silently dropping legitimate short values (e.g.
  // "staff", 5 characters) purely because of an arbitrary minimum
  // length that has nothing to do with whether something is a real,
  // wanted value.
  const COLON_SEGMENTS_PATTERN = /^[^\s:]+(?::[^\s:]+)+$/

  const extract = () => {
    setStats(null)
    if (!input.trim()) { setOutput('No input'); return }

    if (extractMode === 'whole') {
      // No pattern-matching at all -- every non-empty line goes through
      // exactly as typed/pasted, just trimmed. This is what "keep the
      // whole urn:package:telco:tv:X line, quoted" actually needs --
      // the smart extraction below is deliberately trying to pull OUT a
      // meaningful piece, which is the opposite of what's wanted here.
      const wholeLines = input.split('\n').map(l => l.trim()).filter(Boolean)
      const dedupedWhole = [...new Set(wholeLines)]
      setStats({ found: wholeLines.length, unique: dedupedWhole.length })
      if (!dedupedWhole.length) { setOutput('Nothing found'); return }
      const quoteOnly = (val) => quoteIds ? `"${val}"` : val
      // 'plain' -- bare values, no comma at all, one per line.
      // 'quoted' -- same values, but with a trailing comma on every line
      // except the last (for pasting directly into a JS array/JSON list).
      // 'csv' -- all on one line, comma-joined.
      if (format === 'plain') {
        setOutput(dedupedWhole.map(quoteOnly).join('\n'))
      } else if (format === 'csv') {
        setOutput(dedupedWhole.map(quoteOnly).join(', '))
      } else {
        setOutput(dedupedWhole.map((v, i) => (i === dedupedWhole.length - 1 ? quoteOnly(v) : quoteOnly(v) + ',')).join('\n'))
      }
      return
    }

    // One value per line, in this priority order:
    //   1. Whole filename (if the line contains a recognized file extension)
    //   2. Structured IDs anywhere in the line (UUID / Mongo ObjectId / hex16)
    //   3. Generic token pulled out — only if the line looks JSON/key-value/URL-like
    //   4. The whole line, if it's itself one bare ID-like token (no spaces)
    //   5. Fallback — the whole line, cleaned of leading/wrapping punctuation
    const found = input
      .split('\n')
      .flatMap(rawLine => {
        const line = rawLine.trim()
        if (!line) return []

        const fnMatch = line.match(FILENAME_PATTERN)
        if (fnMatch) return [fnMatch[0].trim()]

        // Checked BEFORE hunting for a structured ID buried in the line --
        // if the line is ALREADY one clean token by itself (no spaces), the
        // whole thing IS the id/name the user wants, even if part of it
        // happens to look like a recognizable ID pattern (e.g. a MongoDB
        // ObjectId's \b...\b match would otherwise correctly find just the
        // hex portion of "spotvnow-685a90f432cb0bdbd6e698e2" and silently
        // drop the "spotvnow-" prefix, since a dash counts as a word
        // boundary). This check only fires for lines with no spaces at
        // all, so it doesn't affect the "dig an ID out of messy text"
        // cases below, which are for lines that aren't already this clean.
        if (BARE_TOKEN_PATTERN.test(line)) return [line]

        if (COLON_SEGMENTS_PATTERN.test(line)) return [line.slice(line.lastIndexOf(':') + 1)]

        for (const pattern of STRUCTURED_ID_PATTERNS) {
          const matches = line.match(pattern)
          if (matches && matches.length) return matches
        }

        if (LOOKS_STRUCTURED.test(line)) {
          const generic = line.match(GENERIC_TOKEN)
          if (generic && generic.length) return generic
        }

        const cleaned = line
          .replace(/^[^a-zA-Z0-9\u0080-\uFFFF"']+/, '')
          .replace(/[",{}[\]]+/g, '')
          .trim()
        return cleaned ? [cleaned] : []
      })

    const deduped = [...new Set(found)]
    setStats({ found: found.length, unique: deduped.length })

    if (!deduped.length) { setOutput('Nothing found'); return }

    const quoteOnly = (val) => quoteIds ? `"${val}"` : val
    const fmt = (val, last) => last ? quoteOnly(val) : `${quoteOnly(val)},`

    let result = ''
    if (format === 'plain') {
      result = deduped.map(quoteOnly).join('\n')
    } else if (format === 'quoted') {
      result = deduped.map((v, i) => fmt(v, i === deduped.length - 1)).join('\n')
    } else if (format === 'csv') {
      result = deduped.map((v, i) => fmt(v, i === deduped.length - 1)).join(' ')
    }

    setOutput(result)
  }

  const copy = () => {
    navigator.clipboard.writeText(output)
    setCopied(true)
    setTimeout(() => setCopied(false), 5000)
  }

  // Modal grows with pasted content — more lines → taller modal, up to viewport limits.
  const lineCount   = Math.max(input.split('\n').length, output ? output.split('\n').length : 0)
  const modalHeight = Math.min(92, Math.max(45, 30 + lineCount * 1.4)) // vh, clamped
  const modalWidth  = lineCount > 15 ? 'min(1200px, 96vw)' : 'min(960px, 92vw)'

  const isEmptyState = ['Nothing found', 'No input'].includes(output)

  const fmtBtnProps = (f) => ({
    borderWidth: format === f ? '1.5px' : '1px',
    borderColor: format === f ? C.pu : C.border,
    bg: format === f ? 'rgba(124,106,247,0.08)' : '#fff',
    color: format === f ? C.pu : '#64748b',
  })
  const modeBtnProps = (m) => ({
    borderWidth: extractMode === m ? '1.5px' : '1px',
    borderColor: extractMode === m ? C.pu : C.border,
    bg: extractMode === m ? 'rgba(124,106,247,0.08)' : '#fff',
    color: extractMode === m ? C.pu : '#64748b',
  })

  return (
    <Modal isOpen onClose={onClose} isCentered>
      <ModalOverlay bg="rgba(0,0,0,0.3)" />
      <ModalContent
        maxW={modalWidth} w={modalWidth} h={`${modalHeight}vh`} maxH={`${modalHeight}vh`}
        borderRadius="14px" border={`1px solid ${C.border}`} transition="width .15s, height .15s"
        display="flex" flexDirection="column"
      >
        {/* Header */}
        <Flex align="center" justify="space-between" px={5} py={3.5} borderBottom={`1px solid ${C.border}`}>
          <Flex align="center" gap={2.5}>
            <Flex w="32px" h="32px" borderRadius="8px" bg="rgba(124,106,247,0.1)" align="center" justify="center" fontSize="16px">🔑</Flex>
            <Box>
              <Text fontSize="14px" fontWeight={700} color="#1a1a2e">ID / Title Extractor</Text>
              <Text fontSize="11px" color="#94a3b8">Paste content → extract one clean value per line</Text>
            </Box>
          </Flex>
          <IconButton aria-label="Close" icon={<span>✕</span>} onClick={onClose} size="sm" borderRadius="7px" border={`1px solid ${C.border}`} bg="#f8f8fc" color="#94a3b8" />
        </Flex>

        <Flex flex={1} overflow="hidden">
          {/* Input */}
          <Box flex={1} display="flex" flexDirection="column" borderRight={`1px solid ${C.border}`}>
            <Box px={3.5} py={2} borderBottom={`1px solid ${C.border}`} fontSize="11px" fontWeight={600} color="#94a3b8" textTransform="uppercase" letterSpacing=".06em">
              <Flex justify="space-between" align="center">
                <span>Input — paste anything</span>
                {inputLines > 0 && <Text as="span" textTransform="none" letterSpacing={0} fontWeight={600} color="#64748b">{inputLines.toLocaleString()} line{inputLines === 1 ? '' : 's'}</Text>}
              </Flex>
            </Box>
            <Textarea
              value={input}
              onChange={e => { setInput(e.target.value); if (stats) setStats(null) }}
              placeholder={'Paste filenames, IDs, JSON, CSV, or any text — one item per line...\n\nExample:\nBaalveer_S5_Ep_101_n.mp4\n{"id":"abc-123","name":"test"}\nhttps://api.com/items/def-456\nEpisode 3 - The Return.mkv'}
              flex={1} border="none" outline="none" borderRadius={0} p={3.5} fontSize="12px" fontFamily={C.mono}
              resize="none" color="#1a1a2e" lineHeight={1.6} bg="#fafafa" _focus={{ boxShadow: 'none' }}
              h="100%"
            />
          </Box>

          {/* Output */}
          <Box flex={1} display="flex" flexDirection="column">
            <Flex px={3.5} py={2} borderBottom={`1px solid ${C.border}`} align="center" justify="space-between">
              <Flex align="center" gap={2} minW={0}>
                <Text fontSize="11px" fontWeight={600} color="#94a3b8" textTransform="uppercase" letterSpacing=".06em">Output</Text>
                {stats && stats.unique > 0 && (
                  <Text as="span" fontSize="11px" fontWeight={700} color={C.pu} bg="rgba(124,106,247,0.08)" borderRadius="10px" px={2} py="1px"
                    title={`${stats.found} found, ${stats.unique} unique`}>
                    {stats.unique.toLocaleString()} ID{stats.unique === 1 ? '' : 's'}
                  </Text>
                )}
                {stats && stats.found > stats.unique && (
                  <Text as="span" fontSize="11px" color="#94a3b8" whiteSpace="nowrap">
                    {(stats.found - stats.unique).toLocaleString()} duplicate{stats.found - stats.unique === 1 ? '' : 's'} removed
                  </Text>
                )}
              </Flex>
              {output && !isEmptyState && (
                <Button
                  onClick={copy} size="xs"
                  borderWidth="1px" borderColor={copied ? 'rgba(22,163,74,0.3)' : C.border}
                  bg={copied ? 'rgba(22,163,74,0.06)' : '#fff'} color={copied ? C.green : '#64748b'}
                  fontWeight="normal"
                >
                  {copied ? '✓ Copied' : '📋 Copy'}
                </Button>
              )}
            </Flex>
            <Box as="pre" flex={1} m={0} p={3.5} fontSize="12px" fontFamily={C.mono} color={isEmptyState ? '#94a3b8' : '#1a1a2e'} lineHeight={1.8} overflowY="auto" overflowX="auto" whiteSpace="pre" bg="#fff">
              {output || 'Extracted values will appear here...'}
            </Box>
          </Box>
        </Flex>

        {/* Footer */}
        <Flex px={4} py={3} borderTop={`1px solid ${C.border}`} align="center" gap={2}>
          <Text fontSize="11px" color="#94a3b8" fontWeight={600}>Extract:</Text>
          <Button onClick={() => setExtractMode('smart')} size="xs" fontWeight={600} title="Pulls the meaningful ID/value out of each line" {...modeBtnProps('smart')}>Smart extract</Button>
          <Button onClick={() => setExtractMode('whole')} size="xs" fontWeight={600} title="Keeps each entire line exactly as typed/pasted" {...modeBtnProps('whole')}>Whole line</Button>
          <Box w="1px" h="16px" bg={C.border} mx={1} />
          <Text fontSize="11px" color="#94a3b8" fontWeight={600}>Format:</Text>
          <Button onClick={() => setFormat('quoted')} size="xs" fontWeight={600} {...fmtBtnProps('quoted')}>Lines + comma</Button>
          <Button onClick={() => setFormat('plain')}  size="xs" fontWeight={600} {...fmtBtnProps('plain')}>Plain lines</Button>
          <Button onClick={() => setFormat('csv')}    size="xs" fontWeight={600} {...fmtBtnProps('csv')}>Inline CSV</Button>
          <Box w="1px" h="16px" bg={C.border} mx={1} />
          <Text fontSize="11px" color="#94a3b8" fontWeight={600}>" " wrap</Text>
          <Switch isChecked={quoteIds} onChange={() => setQuoteIds(v => !v)} colorScheme="brand" />
          <Box flex={1} />
          <Button onClick={extract} bg={C.pu} color="#fff" fontWeight={700} fontSize="13px" _hover={{ bg: C.pu2 }}>
            Extract
          </Button>
        </Flex>
      </ModalContent>
    </Modal>
  )
}
