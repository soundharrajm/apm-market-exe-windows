import { useState, useRef, Fragment } from 'react'
import { Box, Flex, Text, Input, Button, Switch, Checkbox, useToast } from '@chakra-ui/react'
import { C, MC, SC } from '../constants.jsx'
import { getApiUrl, parseCSV, truncateResponseBody, downloadFile, resolveTemplate, getSavedTimeoutMs } from '../utils/helpers.js'

export default function CollectionRunner({ collection, envVars, onUpdateCollectionVar, onClose }) {
  const toast = useToast()
  const [iterations,  setIterations]  = useState(1)
  const [delay,       setDelay]       = useState(0)
  const [running,     setRunning]     = useState(false)
  const [results,     setResults]     = useState([])
  const [current,     setCurrent]     = useState(null)
  const [csvRows,     setCsvRows]     = useState([])
  const [csvHeaders,  setCsvHeaders]  = useState([])
  const [csvFile,     setCsvFile]     = useState(null)
  const [selectedReqs, setSelectedReqs] = useState(() => new Set(collection.requests.map(r => r.id)))
  const [expandedKey,  setExpandedKey]  = useState(null)   // 'iterIdx-reqIdx'
  const [quoteIds,     setQuoteIds]     = useState(false)
  const abortRef = useRef(false)
  const csvRef   = useRef(null)

  const colVars = collection.vars || {}
  // resolveTemplate: handles {{base-url}} / {{api.key}} names, Postman
  // dynamic vars ({{$guid}}, {{$timestamp}}...), and non-string input.
  // Precedence: CSV row > chained/extracted > environment in use > collection.
  const resolve = (s, rv = {}, cv = {}) => resolveTemplate(s, rv, cv, envVars, colVars)

  // Get a value out of a parsed JSON body by dot-path, e.g. "data.user.id" or "items[0].id"
  const getByPath = (obj, path) => {
    if (!obj || !path) return undefined
    const exact = path.split('.').reduce((acc, key) => {
      if (acc == null) return undefined
      const m = key.match(/^(\w+)\[(\d+)\]$/)
      if (m) return acc[m[1]]?.[Number(m[2])]
      return acc[key]
    }, obj)
    if (exact !== undefined) return exact

    // Fallback: exact dot-path didn't resolve (e.g. user typed "access_token" but it's
    // actually nested at "data.access_token") — recursively search for a key with that
    // exact name anywhere in the response and use the first match found.
    const lastKey = path.split('.').pop().replace(/\[\d+\]$/, '')
    const search = (node) => {
      if (node == null || typeof node !== 'object') return undefined
      if (Object.prototype.hasOwnProperty.call(node, lastKey)) return node[lastKey]
      for (const val of Object.values(node)) {
        const found = search(val)
        if (found !== undefined) return found
      }
      return undefined
    }
    return search(obj)
  }

  // Auto-detect vars from all requests
  const apiVars = [...new Set(
    collection.requests.flatMap(req => {
      const text = [req.url, req.body || '', ...(req.headers || []).map(h => h.key + ' ' + h.value), ...(req.params || []).map(p => p.key + ' ' + p.value)].join(' ')
      return [...text.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1])
    })
  )]

  const handleCSV = (e) => {
    const file = e.target.files?.[0]; if (!file) return
    setCsvFile(file.name)
    const reader = new FileReader()
    reader.onload = (ev) => {
      const rows = parseCSV(ev.target.result)
      setCsvRows(rows); setCsvHeaders(rows.length ? Object.keys(rows[0]) : [])
      setIterations(rows.length || 1)
    }
    reader.readAsText(file); e.target.value = ''
  }

  const runAll = async () => {
    setRunning(true); setResults([]); abortRef.current = false
    const reqsToRun = collection.requests.filter(r => selectedReqs.has(r.id))
    const totalIter = csvRows.length > 0 ? csvRows.length : iterations
    const all = []

    for (let iter = 1; iter <= totalIter; iter++) {
      if (abortRef.current) break
      const rowVars   = csvRows.length > 0 ? csvRows[iter - 1] : {}
      const chainVars = {}   // values captured from earlier requests THIS iteration — reset each iteration
      const ir = { iter, requests: [], rowVars, chainVars }

      for (let ri = 0; ri < reqsToRun.length; ri++) {
        if (abortRef.current) break
        const req = reqsToRun[ri]
        setCurrent({ iter, reqIdx: ri })
        const t0 = Date.now()
        let status = 0, statusText = '', passed = false, error = null, rawBody = null, rawBodyTruncated = false, rawBodyFull = undefined, rawBodyOriginalLength = 0

        try {
          let url = resolve(req.url, rowVars, chainVars)
          const en = (req.params || []).filter(p => p.enabled && p.key)
          if (en.length) {
            const qs = en.map(p => `${encodeURIComponent(p.key)}=${encodeURIComponent(resolve(p.value, rowVars, chainVars))}`).join('&')
            url = url + (url.includes('?') ? '&' : '?') + qs
          }
          const hdrs = {}
          ;(req.headers || []).filter(h => h.enabled && h.key).forEach(h => { hdrs[h.key] = resolve(h.value, rowVars, chainVars) })
          const auth = req.auth || {}
          if (auth.type === 'bearer' && auth.token) hdrs['Authorization'] = 'Bearer ' + resolve(auth.token, rowVars, chainVars)
          if (auth.type === 'basic'  && auth.username) hdrs['Authorization'] = 'Basic ' + btoa(auth.username + ':' + auth.password)
          if (auth.type === 'apikey' && auth.key && auth.in === 'header') hdrs[auth.key] = auth.value

          let body = undefined
          let multipartParts = undefined
          if (!['GET', 'HEAD'].includes(req.method) && req.bodyType !== 'none') {
            if (req.bodyType === 'form') {
              // req.body is empty for form-type requests -- their data
              // lives in req.formFields instead (the same array
              // RequestEditor's Body > Form tab reads/writes). Checking
              // req.body alone here meant a form-type request silently
              // sent NO body at all when run through a collection.
              const formPairs = (req.formFields || [])
                .filter(p => p.enabled && p.key)
                .map(p => `${encodeURIComponent(resolve(p.key, rowVars, chainVars))}=${encodeURIComponent(resolve(p.value, rowVars, chainVars))}`)
              if (formPairs.length) {
                body = formPairs.join('&')
                if (!Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/x-www-form-urlencoded'
              }
            } else if (req.bodyType === 'multipart') {
              // See App.jsx's own multipart handling for the full
              // reasoning -- same approach here: a structured parts list
              // (not a string body), no Content-Type set (the real
              // boundary can only come from the encoder in main.js), and
              // a file field with nothing chosen is skipped rather than
              // sent broken.
              multipartParts = (req.multipartFields || [])
                .filter(f => f.enabled && f.key && (f.type === 'file' ? f.filePath : true))
                .map(f => f.type === 'file'
                  ? { name: resolve(f.key, rowVars, chainVars), isFile: true, filePath: f.filePath, fileName: f.fileName || f.filePath.split(/[\\/]/).pop() }
                  : { name: resolve(f.key, rowVars, chainVars), isFile: false, value: resolve(f.value, rowVars, chainVars) }
                )
            } else if (req.body) {
              // keep an imported Content-Type (XML, text...) instead of forcing JSON
              if (req.bodyType === 'json' && !Object.keys(hdrs).some(k => k.toLowerCase() === 'content-type')) hdrs['Content-Type'] = 'application/json'
              body = resolve(req.body, rowVars, chainVars)
            }
          }

          let d
          if (window.electronAPI?.isElectron) {
            // Routes through the Node.js main process (see
            // send-http-request in electron/main.js) instead of this
            // renderer's own fetch() -- same reasoning as App.jsx's
            // sendReq: Node's fetch has none of a browser's
            // forbidden-header restrictions, verified directly against a
            // local test server. Credential-stripping from the URL now
            // happens once, centrally, in that handler -- not duplicated
            // here anymore.
            const result = await window.electronAPI.sendRequest({ url, method: req.method, headers: hdrs, body: body || undefined, multipartParts: multipartParts || undefined, timeoutMs: getSavedTimeoutMs() })
            if (result.networkError) {
              throw new Error(`${result.message}${result.code ? ` (${result.code})` : ''}`)
            }
            d = { status: result.status, status_text: result.statusText, body: result.body }
          } else {
            // Browser — use Vercel proxy (also needs credentials stripped, since the
            // serverless function's own server-side fetch() rejects embedded userinfo too)
            let proxyUrl = url
            const credMatch = url.match(/^(https?:\/\/)([^:@\s]+):([^@\s]+)@(.+)$/)
            if (credMatch) {
              proxyUrl = credMatch[1] + credMatch[4]
              hdrs['Authorization'] = 'Basic ' + btoa(credMatch[2] + ':' + credMatch[3])
            }
            const r = await fetch(getApiUrl() + '/proxy', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: proxyUrl, method: req.method, headers: hdrs, body }) })
            d = await r.json()
          }
          status = d.status; statusText = d.status_text; passed = status >= 200 && status < 300
          {
            const capped = truncateResponseBody(d.body ?? null)
            rawBody = capped.body
            rawBodyTruncated = capped.truncated
            rawBodyFull = capped.truncated ? (d.body ?? null) : undefined
            rawBodyOriginalLength = capped.originalLength
          }

          // ── Chain: extract configured JSON paths from this response into {{vars}} ──
          // Available to every subsequent request in this same iteration.
          // Rules live on the request itself (request.extract) — edit them in the
          // Request Editor's 🔗 Extract tab, where there's room to see what you're doing.
          const rules = req.extract || []
          if (rules.length && rawBody) {
            try {
              const parsedBody = JSON.parse(rawBody)
              rules.forEach(({ path, varName }) => {
                if (!varName || !path) return
                const val = getByPath(parsedBody, path)
                if (val !== undefined) {
                  const strVal = typeof val === 'object' ? JSON.stringify(val) : String(val)
                  chainVars[varName] = strVal
                  // Persist into the collection's variables too — so {{varName}} still
                  // resolves after the run ends (e.g. in the Auth tab's Bearer field),
                  // not just for the rest of this run.
                  onUpdateCollectionVar?.(varName, strVal)
                }
              })
            } catch { /* response wasn't JSON — nothing to extract */ }
          }
        } catch (e) { error = e.message; passed = false }

        ir.requests.push({ name: req.name, method: req.method, status, statusText, passed, error, elapsed: Date.now() - t0, rawBody: rawBody ?? null, rawBodyTruncated, rawBodyFull, rawBodyOriginalLength })
        if (delay > 0) await new Promise(r => setTimeout(r, delay))
      }

      all.push(ir); setResults([...all])
    }

    setCurrent(null); setRunning(false)
  }

  const totReqs = results.flatMap(r => r.requests)
  const passed  = totReqs.filter(r => r.passed).length
  const failed  = totReqs.filter(r => !r.passed).length

  return (
    <Box position="fixed" inset={0} zIndex={200} bg="rgba(0,0,0,0.3)" display="flex" alignItems="center" justifyContent="center"
      onClick={e => { if (e.target === e.currentTarget && !running) onClose() }}>
      <Box bg="#fff" borderWidth="1px" borderColor={C.border} borderRadius="14px" w="min(920px,95vw)" maxH="88vh" display="flex" flexDirection="column" boxShadow="0 8px 40px rgba(0,0,0,0.12)">

        {/* Header */}
        <Flex align="center" justify="space-between" px={5} pt={4} pb={1}>
          <Box>
            <Text fontSize="12px" color="#6B6F8C">Run collection · {collection.requests.length} requests</Text>
            <Text fontSize="20px" fontWeight={700} color="#161828" lineHeight={1.2}>{collection.name}</Text>
          </Box>
          {!running && (
            <Button onClick={onClose} size="sm" w="36px" h="36px" borderRadius="9px" borderWidth="1px" borderColor="#DADDEB" bg="#fff" color="#6B6F8C" aria-label="Close">✕</Button>
          )}
        </Flex>
        {/* progress (Concept A): passed green, failed red */}
        {(running || totReqs.length > 0) && (() => {
          const planned = Math.max(1, selectedReqs.size * Math.max(1, csvRows.length || iterations))
          const pct = (n) => Math.min(100, (n / planned) * 100)
          return (
            <Flex h="6px" mx={5} mt={3} borderRadius="full" overflow="hidden" bg="#ECEEF6" role="img"
              aria-label={`${passed} passed, ${failed} failed`}>
              <Box w={`${pct(passed)}%`} bg="#10b981" transition="width .3s" />
              <Box w={`${pct(failed)}%`} minW={failed ? '3px' : 0} bg="#dc2626" transition="width .3s" />
            </Flex>
          )
        })()}

        <Flex flex={1} overflow="hidden" mt={3} borderTop={`1px solid ${C.border}`}>
          {/* Left panel */}
          <Box w="240px" borderRight={`1px solid ${C.border}`} p={4} display="flex" flexDirection="column" gap={3.5} flexShrink={0} overflowY="auto">

            {/* CSV Upload */}
            <Box>
              <Text fontSize="11px" color="#94a3b8" fontWeight={600} textTransform="uppercase" letterSpacing=".06em" display="block" mb={1.5}>Data File (CSV)</Text>
              <Input ref={csvRef} type="file" accept=".csv" display="none" onChange={handleCSV} />
              <Button onClick={() => csvRef.current?.click()} w="100%" size="sm" justifyContent="flex-start" fontWeight="normal"
                borderStyle="dashed" borderWidth="1.5px" borderColor={C.border}
                bg={csvFile ? 'rgba(124,106,247,0.04)' : '#f8f8fc'} color={csvFile ? C.pu : '#94a3b8'} fontSize="11px"
                overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
                {csvFile ? '📄 ' + csvFile : '↑ Upload CSV'}
              </Button>
              {csvHeaders.length > 0 && (
                <Box mt={2} px={2.25} py={1.75} bg="#f8f8fc" borderWidth="1px" borderColor={C.border} borderRadius="7px">
                  <Text fontSize="10px" fontWeight={700} color="#64748b" mb={1.25}>Column mapping:</Text>
                  {apiVars.map(v => (
                    <Flex key={v} align="center" gap={1.5} mb={0.75}>
                      <Text as="span" fontFamily={C.mono} fontSize="10px" color={C.pu}>{`{{${v}}}`}</Text>
                      <Text as="span" fontSize="10px" color="#94a3b8">→</Text>
                      {csvHeaders.includes(v)
                        ? <Text as="span" fontSize="10px" color={C.green} fontFamily={C.mono}>✓ {v}</Text>
                        : <Text as="span" fontSize="10px" color={C.red}>⚠ missing</Text>}
                    </Flex>
                  ))}
                </Box>
              )}
              {csvFile && (
                <Button onClick={() => { setCsvFile(null); setCsvRows([]); setCsvHeaders([]); setIterations(1) }}
                  mt={1} size="xs" variant="link" color="#94a3b8" fontWeight="normal">✕ Remove</Button>
              )}
            </Box>

            {/* Iterations */}
            <Box>
              <Text fontSize="11px" color="#94a3b8" fontWeight={600} textTransform="uppercase" letterSpacing=".06em" display="block" mb={1.5}>
                Iterations {csvRows.length > 0 && <Text as="span" color={C.pu} fontWeight={400} textTransform="none">({csvRows.length} from CSV)</Text>}
              </Text>
              <Input type="number" min={1} max={1000} value={iterations} onChange={e => setIterations(Number(e.target.value))} isDisabled={csvRows.length > 0}
                w="100%" size="sm" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border} fontSize="13px" color={csvRows.length > 0 ? '#94a3b8' : '#1a1a2e'} fontFamily={C.mono} />
            </Box>

            {/* Delay */}
            <Box>
              <Text fontSize="11px" color="#94a3b8" fontWeight={600} textTransform="uppercase" letterSpacing=".06em" display="block" mb={1.5}>Delay (ms)</Text>
              <Input type="number" min={0} max={10000} value={delay} onChange={e => setDelay(Number(e.target.value))}
                w="100%" size="sm" bg="#f8f8fc" borderWidth="1.5px" borderColor={C.border} fontSize="13px" color="#1a1a2e" fontFamily={C.mono} />
            </Box>

            {/* Request selector */}
            <Box flex={1}>
              <Flex fontSize="11px" color="#94a3b8" fontWeight={600} textTransform="uppercase" letterSpacing=".06em" mb={1.5} justify="space-between">
                <Text as="span">Requests</Text>
                <Flex gap={1.5}>
                  <Button onClick={() => setSelectedReqs(new Set(collection.requests.map(r => r.id)))} size="xs" variant="link" color={C.pu} fontWeight="normal">All</Button>
                  <Button onClick={() => setSelectedReqs(new Set())} size="xs" variant="link" color="#94a3b8" fontWeight="normal">None</Button>
                </Flex>
              </Flex>
              {collection.requests.map((req, i) => {
                const mc  = MC[req.method] || MC.GET
                const sel = selectedReqs.has(req.id)
                const isActive = current && current.reqIdx === i
                const rules = (req.extract || []).filter(r => r.varName)

                return (
                  <Flex key={req.id} title={rules.length ? `Extracts: ${rules.map(r => `${r.path} → {{${r.varName}}}`).join(', ')}` : undefined}
                    align="center" gap={1.5} py={1} opacity={running && !isActive ? 0.45 : 1}>
                    <Flex onClick={() => { if (!running) { const s = new Set(selectedReqs); sel ? s.delete(req.id) : s.add(req.id); setSelectedReqs(s) } }}
                      align="center" gap={1.5} cursor="pointer" flex={1} minW={0}>
                      <Checkbox isChecked={sel} onChange={() => {}} colorScheme="brand" />
                      {isActive && <Box w="6px" h="6px" borderRadius="50%" bg={C.amber} flexShrink={0} sx={{ animation: 'apm-pulse 1s infinite' }} />}
                      <Text as="span" fontSize="9px" fontWeight={700} color={mc.text} bg={mc.bg} border={`1px solid ${mc.border}`} borderRadius="3px" px={1} fontFamily={C.mono} flexShrink={0}>{req.method}</Text>
                      <Text fontSize="11px" color={sel ? '#1a1a2e' : '#94a3b8'} overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">{req.name}</Text>
                    </Flex>
                    {rules.length > 0 && (
                      <Text as="span" flexShrink={0} fontSize="10px" px={1.25} py={0.25} borderRadius="5px"
                        borderWidth="1px" borderColor={C.pu} bg="rgba(124,106,247,0.08)" color={C.pu}>
                        🔗 {rules.length}
                      </Text>
                    )}
                  </Flex>
                )
              })}
              <Text fontSize="10px" color="#94a3b8" mt={2} lineHeight={1.4}>
                To configure extraction rules, open the request in the editor and use its <Text as="b" color={C.pu}>🔗 Extract</Text> tab — more room to work with there.
              </Text>
            </Box>

            {!running
              ? <Button onClick={runAll} w="100%" size="md" bg={C.green} color="#fff" fontWeight={700} fontSize="13px" _hover={{ opacity: 0.9 }}>▶ Run All</Button>
              : <Button onClick={() => abortRef.current = true} w="100%" size="md" bg={C.red} color="#fff" fontWeight={700} fontSize="13px" _hover={{ opacity: 0.9 }}>⏹ Stop</Button>
            }
          </Box>

          {/* Results */}
          <Box flex={1} overflowY="auto" p={4}>
            <Box as="style">{`@keyframes apm-pulse{0%,100%{opacity:1}50%{opacity:0.4}}`}</Box>

            {totReqs.length > 0 && (
              <Flex gap={2.5} mb={4} px={3.5} py={2.5} bg="#f8f8fc" borderWidth="1px" borderColor={C.border} borderRadius="10px" align="center">
                {[['Total', totReqs.length, '#1a1a2e'], ['Passed', passed, C.green], ['Failed', failed, C.red]].map(([l, v, c]) => (
                  <Flex key={l} align="center" gap={1.5}>
                    <Text fontSize="11px" color="#94a3b8" fontWeight={600}>{l}</Text>
                    <Text fontSize="13px" fontWeight={700} color={c} bg={c + '12'} borderRadius="5px" px={2} fontFamily={C.mono}>{v}</Text>
                  </Flex>
                ))}
                <Text ml="auto" fontSize="11px" color="#94a3b8">{running ? `Running ${results.length + 1}/${csvRows.length || iterations}…` : `${results.length}/${csvRows.length || iterations} done`}</Text>
                {/* " " IDs toggle */}
                <Flex align="center" gap={1.5} ml={2}>
                  <Text fontSize="11px" color="#94a3b8">" " IDs</Text>
                  <Switch isChecked={quoteIds} onChange={() => setQuoteIds(v => !v)} colorScheme="brand" size="sm" />
                </Flex>
              </Flex>
            )}

            {results.length === 0 && !running && (
              <Box textAlign="center" py={10} color="#cbd5e1">
                <Box fontSize="40px" mb={3}>▶</Box>
                <Text fontSize="13px">Click Run All to start</Text>
              </Box>
            )}

            {results.map(iter => (
              <Box key={iter.iter} mb={3.5} borderWidth="1px" borderColor={C.border} borderRadius="10px" overflow="hidden">
                <Flex px={3.5} py={2} bg="#f8f8fc" borderBottom={`1px solid ${C.border}`} align="center" gap={2.5} wrap="wrap">
                  <Text fontSize="12px" fontWeight={600} color="#64748b">Iteration {iter.iter}</Text>
                  {iter.rowVars && Object.keys(iter.rowVars).length > 0 && (
                    <Flex gap={1} wrap="wrap">
                      {Object.entries(iter.rowVars).map(([k, v]) => (
                        <Text key={k} as="span" fontSize="10px" fontFamily={C.mono} bg="rgba(124,106,247,0.08)" border="1px solid rgba(124,106,247,0.2)" borderRadius="4px" px={1.5} color={C.pu}>{k}={v}</Text>
                      ))}
                    </Flex>
                  )}
                  {iter.chainVars && Object.keys(iter.chainVars).length > 0 && (
                    <Flex gap={1} wrap="wrap" align="center">
                      <Text as="span" fontSize="9px" color="#94a3b8">🔗</Text>
                      {Object.entries(iter.chainVars).map(([k, v]) => (
                        <Text key={k} as="span" title={v} fontSize="10px" fontFamily={C.mono} bg="rgba(22,163,74,0.08)" border="1px solid rgba(22,163,74,0.2)" borderRadius="4px" px={1.5} color={C.green} maxW="160px" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
                          {k}={v.length > 24 ? v.slice(0, 24) + '…' : v}
                        </Text>
                      ))}
                    </Flex>
                  )}
                </Flex>
                <Box as="table" w="100%" style={{ borderCollapse: 'collapse' }}>
                  <Box as="thead">
                    <Box as="tr" bg="#fafafa">
                      {['Request', 'Method', 'Status', 'Result', 'Time'].map(h => (
                        <Box as="th" key={h} px={3} py={1.75} textAlign="left" fontSize="11px" color="#94a3b8" fontWeight={600} borderBottom={`1px solid ${C.border}`}>{h}</Box>
                      ))}
                    </Box>
                  </Box>
                  <Box as="tbody">
                    {iter.requests.map((r, i) => {
                      const mc  = MC[r.method] || MC.GET
                      const sc  = SC(r.status)
                      const key = `${iter.iter}-${i}`
                      const isOpen = expandedKey === key

                      // Format body with optional ID quoting
                      let prettyBody = r.rawBody ?? ''
                      if (prettyBody) {
                        try {
                          let parsed = JSON.parse(prettyBody)
                          if (quoteIds) {
                            const quoteIdFields = (obj) => {
                              if (Array.isArray(obj)) return obj.map(quoteIdFields)
                              if (obj && typeof obj === 'object') {
                                return Object.fromEntries(Object.entries(obj).map(([k, v]) => {
                                  if (/^(id|_id|uuid|guid)$/i.test(k) && (typeof v === 'number' || typeof v === 'string')) return [k, String(v)]
                                  return [k, quoteIdFields(v)]
                                }))
                              }
                              return obj
                            }
                            parsed = quoteIdFields(parsed)
                          }
                          prettyBody = JSON.stringify(parsed, null, 2)
                        } catch {}
                      }

                      return (
                        <Fragment key={key}>
                          <Box as="tr" onClick={() => setExpandedKey(isOpen ? null : key)}
                            borderBottom={isOpen ? 'none' : `1px solid ${C.border}`} cursor="pointer"
                            bg={isOpen ? 'rgba(124,106,247,0.04)' : 'transparent'}
                            _hover={{ bg: isOpen ? 'rgba(124,106,247,0.04)' : '#f8f8fc' }}>
                            <Box as="td" px={3} py={2} fontSize="12px" color="#1a1a2e" maxW="180px" overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap">
                              <Text as="span" mr={1.5} fontSize="10px" color="#94a3b8">{isOpen ? '▾' : '▸'}</Text>{r.name}
                            </Box>
                            <Box as="td" px={3} py={2}><Text as="span" fontSize="9px" fontWeight={700} color={mc.text} bg={mc.bg} border={`1px solid ${mc.border}`} borderRadius="3px" px={1.25} fontFamily={C.mono}>{r.method}</Text></Box>
                            <Box as="td" px={3} py={2}>
                              {r.status > 0
                                ? <Text as="span" fontSize="11px" fontWeight={700} color={sc} bg={sc + '15'} border={`1px solid ${sc}55`} borderRadius="5px" px={2} fontFamily={C.mono}>{r.status} {r.statusText}</Text>
                                : <Text as="span" color="#94a3b8" fontSize="11px">—</Text>}
                            </Box>
                            <Box as="td" px={3} py={2}>
                              {r.error
                                ? <Text as="span" fontSize="11px" fontWeight={700} color={C.red} bg="rgba(220,38,38,0.08)" border="1px solid rgba(220,38,38,0.2)" borderRadius="5px" px={2.5} py={0.75}>✗ Error</Text>
                                : r.passed
                                  ? <Text as="span" fontSize="11px" fontWeight={700} color={C.green} bg="rgba(22,163,74,0.08)" border="1px solid rgba(22,163,74,0.2)" borderRadius="5px" px={2.5} py={0.75}>✓ Passed</Text>
                                  : <Text as="span" fontSize="11px" fontWeight={700} color={C.red} bg="rgba(220,38,38,0.08)" border="1px solid rgba(220,38,38,0.2)" borderRadius="5px" px={2.5} py={0.75}>✗ Failed</Text>}
                            </Box>
                            <Box as="td" px={3} py={2} fontSize="11px" color="#94a3b8" fontFamily={C.mono}>{r.elapsed}ms</Box>
                          </Box>
                          {isOpen && (
                            <Box as="tr">
                              <Box as="td" colSpan={5} p={0} borderBottom={`1px solid ${C.border}`}>
                                <Box bg="#f8f8fc" borderTop={`1px solid ${C.border}`} px={3.5} py={2.5}>
                                  <Flex align="center" gap={2} mb={1.5}>
                                    <Text fontSize="10px" fontWeight={700} color="#94a3b8" textTransform="uppercase" letterSpacing=".06em">Response body</Text>
                                    {r.rawBodyTruncated && r.rawBodyFull && (
                                      <Button
                                        onClick={async () => {
                                          const filename = `response-${r.name}-full-${Date.now()}.json`
                                          try {
                                            const result = await downloadFile(filename, r.rawBodyFull)
                                            if (result.cancelled) return
                                            toast({
                                              title: 'Download complete',
                                              description: `${result.name} (${(r.rawBodyOriginalLength / 1_000_000).toFixed(1)}MB) saved${result.path ? ` to ${result.path}` : ' to your Downloads folder'}.`,
                                              status: 'success', duration: 4000, isClosable: true, position: 'bottom-right',
                                            })
                                          } catch (e) {
                                            toast({ title: 'Download failed', description: e.message, status: 'error', duration: 5000, isClosable: true, position: 'bottom-right' })
                                          }
                                        }}
                                        ml="auto" size="xs" fontWeight={600}
                                        borderWidth="1px" borderColor="rgba(217,119,6,0.4)" bg="#fff" color="#92400e"
                                      >
                                        ⚠️ Truncated -- ⬇ Download full ({(r.rawBodyOriginalLength / 1_000_000).toFixed(1)}MB)
                                      </Button>
                                    )}
                                  </Flex>
                                  <Box as="pre" m={0} fontSize="11px" fontFamily={C.mono} color="#1a1a2e" whiteSpace="pre-wrap" wordBreak="break-all" maxH="260px" overflowY="auto" lineHeight={1.6}>
                                    {prettyBody || (r.error ? `Error: ${r.error}` : '(empty)')}
                                  </Box>
                                </Box>
                              </Box>
                            </Box>
                          )}
                        </Fragment>
                      )
                    })}
                  </Box>
                </Box>
              </Box>
            ))}
          </Box>
        </Flex>
      </Box>
    </Box>
  )
}
