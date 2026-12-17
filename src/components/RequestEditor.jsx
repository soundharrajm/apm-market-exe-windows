import { useState, useRef, useEffect, memo } from 'react'
import {
  Box, Flex, Input, Select, Button,
  Popover, PopoverTrigger, PopoverContent, PopoverBody, PopoverArrow,
  Tooltip, Badge, Circle,
} from '@chakra-ui/react'
import { C, MC, METHODS } from '../constants.jsx'
import { parseCurl, isCurlCommand, buildCurl, resolveTemplate } from '../utils/helpers.js'
import KeyValueEditor from './KeyValueEditor.jsx'
import MultipartEditor from './MultipartEditor.jsx'
import AuthEditor     from './AuthEditor.jsx'
import ExtractEditor  from './ExtractEditor.jsx'
import SmartUrlBar    from './SmartUrlBar.jsx'
import JsonBodyEditor from './JsonBodyEditor.jsx'

// Memoized: App passes stable props (memoized data + S() callbacks), so this
// only redraws when something it shows actually changes.
export default memo(RequestEditor)

function RequestEditor({ request, onUpdate, onSend, onCancel, loading, envVars, collectionVars, onUpdateCollectionVar, onOpenCsvRunner }) {
  // Params / Headers / Body / … remembered PER REQUEST, so switching tabs
  // doesn't carry one request's choice over to another
  const [tabByReq, setTabByReq] = useState({})
  const tab = tabByReq[request.id] || 'params'
  const setTab = (t) => setTabByReq(m => ({ ...m, [request.id]: t }))
  const [copied, setCopied] = useState(false)
  // Responsive: measure our own width (the pane, not the window -- the
  // sidebar and splits change it) and compact the toolbar when narrow.
  const rootRef = useRef(null)
  const [paneW, setPaneW] = useState(1000)
  useEffect(() => {
    const el = rootRef.current; if (!el) return
    const measure = () => setPaneW(el.getBoundingClientRect().width || 1000)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(measure); ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const compact = paneW < 760   // icons instead of labels on secondary buttons
  // short pane (small window or a low split): tighter vertical spacing so the
  // body editor keeps most of the height
  const [paneH, setPaneH] = useState(800)
  useEffect(() => {
    const el = rootRef.current; if (!el || typeof ResizeObserver === 'undefined') return
    const ro = new ResizeObserver(() => setPaneH(el.getBoundingClientRect().height || 800)); ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const short = paneH < 420
  const narrow = paneW < 520    // URL bar on its own row
  const [timeout, setTimeout_] = useState(() => parseInt(localStorage.getItem('apm_timeout') || '30'))
  const [showTimeout, setShowTimeout] = useState(false)
  const mc = MC[request.method] || MC.GET

  // Same resolver as App.sendReq and both runners: environment in use >
  // collection vars (empty values fall through), {{base-url}}/{{api.key}}
  // names, {{$guid}} etc.
  const resolve = (s) => resolveTemplate(s, envVars, collectionVars)

  const urlWithParams = () => {
    const en = (request.params || []).filter(p => p.enabled && p.key)
    let base = resolve(request.url)
    if (!en.length) return base
    try {
      const u = new URL(base)
      const tabKeys = new Set(en.map(p => p.key))
      tabKeys.forEach(k => u.searchParams.delete(k))
      en.forEach(p => u.searchParams.append(resolve(p.key), resolve(p.value)))
      return u.toString()
    } catch {}
    const qs = en.map(p => `${encodeURIComponent(resolve(p.key))}=${encodeURIComponent(resolve(p.value))}`).join('&')
    const baseNoQs = base.split('?')[0]
    return `${baseNoQs}?${qs}`
  }

  // Concept A: soft pill tabs (the has-data dot sits inside each one)
  const tabBtnProps = (t) => ({
    borderWidth: '1px',
    borderColor: 'transparent',
    borderRadius: '8px',
    bg: tab === t ? '#F1EFFF' : 'transparent',
    color: tab === t ? '#4335C2' : '#6B6F8C',
    _hover: { bg: tab === t ? '#EAE6FF' : 'rgba(20,22,40,0.04)' },
  })

  const copyAsCurl = () => {
    const curl = buildCurl(request, urlWithParams(), resolve)
    if (window.electronAPI?.writeClipboard) {
      window.electronAPI.writeClipboard(curl)
    } else {
      navigator.clipboard.writeText(curl)
    }
    setCopied(true)
    setTimeout(() => setCopied(false), 5000)
    setTimeout(() => {
      const urlInput = document.querySelector('input[placeholder*="paste cURL"]')
      if (urlInput) urlInput.focus()
    }, 100)
  }

  const handleTimeoutChange = (val) => {
    const n = Math.max(1, parseInt(val) || 30)
    setTimeout_(n)
    localStorage.setItem('apm_timeout', n)
  }

  const handleSend = () => onSend(urlWithParams(), timeout * 1000)

  return (
    <Flex ref={rootRef} flex={1} direction="column" overflow="hidden" minW={0}>

      {/* Request name */}
      <Box px={compact ? 3 : 4} pt={short ? 1 : 2} flexShrink={0}>
        <Input
          value={request.name} onChange={e => onUpdate({ ...request, name: e.target.value })}
          variant="unstyled" fontSize={short ? '14px' : '16px'} fontWeight={600} color="#1a1a2e" w="100%" h={short ? '24px' : undefined}
        />
      </Box>

      {/* URL bar -- wraps to two rows on very narrow panes; the URL input
          keeps a usable minimum width instead of being crushed */}
      <Flex gap={2} px={compact ? 3 : 4} py={short ? 1 : 2} flexShrink={0} wrap={narrow ? 'wrap' : 'nowrap'} rowGap={2} align="center">
        <Select
          value={request.method} onChange={e => onUpdate({ ...request, method: e.target.value })}
          bg={mc.bg} borderWidth="1.5px" borderColor={mc.border} borderRadius="8px" fontSize="12px" fontWeight={700} color={mc.text} fontFamily={C.mono}
          w="auto"
        >
          {METHODS.map(m => <option key={m} value={m} style={{ background: '#fff', color: '#1a1a2e' }}>{m}</option>)}
        </Select>

        <Box flex={1} minW={narrow ? 'calc(100% - 110px)' : '180px'} display="flex">
        <SmartUrlBar
          value={request.url}
          onChange={url => onUpdate({ ...request, url })}
          onPasteUrl={rawText => {
            // A request still called "New Request" gets named after the
            // pasted URL's path (e.g. ".../content/usage/<id>" → "content/usage")
            const isDefaultName = !request.name || /^(new request|untitled( request)?)$/i.test(request.name.trim())
            const named = (u) => (isDefaultName ? { name: nameFromUrl(u) || request.name } : {})
            const extractParams = (urlStr) => {
              try {
                const u = new URL(urlStr)
                if (!u.search) return { url: urlStr, params: [] }
                const params = []
                u.searchParams.forEach((v, k) => params.push({ id: Math.random().toString(36).slice(2), key: k, value: v, enabled: true }))
                return { url: u.origin + u.pathname, params }
              } catch { return { url: urlStr, params: [] } }
            }

            if (isCurlCommand(rawText)) {
              try {
                const c = parseCurl(rawText)
                const { url: cleanUrl, params } = extractParams(c.url)
                const existingEmpty = [{ id: Math.random().toString(36).slice(2), key: '', value: '', enabled: false }]

                // A curl command's Authorization can arrive two different
                // ways: -u user:pass (already handled below via
                // c.basicAuth), OR a plain -H 'authorization: Bearer ...'
                // header, which parseCurl correctly puts into c.headers as
                // a regular header entry -- it has no way to know that's
                // "special" on its own. Left as a plain header, it not
                // only fails to populate the Auth tab, it actively
                // duplicates: sendReq/buildCurl BOTH add their own
                // Authorization header from auth.token whenever
                // auth.type==='bearer', on top of whatever's already
                // sitting in the imported headers list -- producing two
                // Authorization headers with the same value, exactly what
                // you're seeing. Extracting it here and removing it from
                // the plain headers list is what prevents that.
                const authHeaders = c.headers.filter(h => h.key.toLowerCase() === 'authorization')
                const bearerHeader = authHeaders.find(h => /^Bearer\s+/i.test(h.value))
                const bearerMatch = bearerHeader?.value.match(/^Bearer\s+(.+)$/i)
                const remainingHeaders = c.headers.filter(h => h.key.toLowerCase() !== 'authorization')

                let auth = request.auth
                if (c.basicAuth) {
                  auth = { type: 'basic', username: c.basicAuth.username, password: c.basicAuth.password, token: '', key: '', value: '', in: 'header' }
                } else if (bearerMatch) {
                  auth = { type: 'bearer', token: bearerMatch[1], username: '', password: '', key: '', value: '', in: 'header' }
                }

                // bodyType was previously hardcoded to 'json' any time a
                // body existed at all -- wrong for the very common case
                // of a curl command whose body is actually
                // application/x-www-form-urlencoded (parseCurl adds that
                // Content-Type header itself now when one wasn't already
                // given -- see helpers.js). Derived from the real header
                // instead, matching curl's own on-the-wire behavior.
                const contentTypeHeader = c.headers.find(h => h.key.toLowerCase() === 'content-type')?.value?.toLowerCase() || ''
                let bodyType = request.bodyType
                let formRows = null
                let multipartFields = null
                if (c.bodyType === 'multipart') {
                  // Explicit signal from parseCurl itself -- unlike the
                  // json/form/raw cases below, a pure -F command has an
                  // empty c.body (deliberately not flattened into a
                  // string), so there's no Content-Type header to sniff
                  // here at all; this has to be checked before, not as
                  // part of, the c.body-based branch below.
                  bodyType = 'multipart'
                  multipartFields = c.multipartFields
                } else if (c.body) {
                  if (contentTypeHeader.includes('application/x-www-form-urlencoded')) {
                    bodyType = 'form'
                    // This app's 'form' bodyType reads from request.params
                    // (the SAME array/editor the Params tab uses), not
                    // from request.body -- so the encoded "k=v&k2=v2"
                    // string has to actually be split into individual
                    // rows here, not just relabeled.
                    formRows = c.body.split('&').filter(Boolean).map(pair => {
                      const eq = pair.indexOf('=')
                      const rawKey = eq === -1 ? pair : pair.slice(0, eq)
                      const rawVal = eq === -1 ? '' : pair.slice(eq + 1)
                      let key = rawKey, value = rawVal
                      try { key = decodeURIComponent(rawKey.replace(/\+/g, ' ')) } catch {}
                      try { value = decodeURIComponent(rawVal.replace(/\+/g, ' ')) } catch {}
                      return { id: Math.random().toString(36).slice(2), key, value, enabled: true }
                    })
                  } else if (contentTypeHeader.includes('application/json')) {
                    bodyType = 'json'
                  } else {
                    // XML, text/plain, or no Content-Type header at all --
                    // 'raw' is a closer fit than defaulting to 'json' for
                    // any of these (no JSON-shaped placeholder shown,
                    // no attempt to validate/format it as JSON).
                    bodyType = 'raw'
                  }
                }

                onUpdate({
                  ...request,
                  ...named(c.url),
                  method  : c.method,
                  url     : cleanUrl,
                  // Query-string params (from the URL itself) go to
                  // request.params as before; form body fields go to
                  // their own request.formFields array now -- these two
                  // used to be conflated into one array, which meant a
                  // curl-imported form body also silently showed up as
                  // URL query params in the Params tab.
                  params  : params.length ? [...params, ...existingEmpty] : request.params,
                  formFields: formRows ? [...formRows, { id: Math.random().toString(36).slice(2), key: '', value: '', enabled: false }] : request.formFields,
                  multipartFields: multipartFields ? [...multipartFields, { id: Math.random().toString(36).slice(2), key: '', enabled: false, type: 'text', value: '', filePath: '', fileName: '' }] : request.multipartFields,
                  headers : remainingHeaders.length ? [...remainingHeaders, { id: Math.random().toString(36).slice(2), key: '', value: '', enabled: false }] : request.headers,
                  body    : (formRows || multipartFields) ? request.body : (c.body || request.body),
                  bodyType,
                  auth,
                })
                return
              } catch {}
            }
            const { url: cleanUrl, params } = extractParams(rawText)
            if (params.length) {
              const existingNonEmpty = (request.params || []).filter(p => p.key && !params.find(np => np.key === p.key))
              onUpdate({ ...request, ...named(rawText), url: cleanUrl, params: [...params, ...existingNonEmpty, { id: Math.random().toString(36).slice(2), key: '', value: '', enabled: false }] })
              return
            }
            onUpdate({ ...request, ...(/^https?:\/\//i.test(rawText.trim()) ? named(rawText.trim()) : {}), url: rawText })
          }}
          onSend={handleSend}
          envVars={envVars}
          collectionVars={collectionVars}
          onUpdateCollectionVar={onUpdateCollectionVar}
        />
        </Box>

        {/* Send button */}
        {/* While this request is in flight, Send becomes Cancel for THIS
            request only -- other tabs' requests and CSV runs carry on */}
        <Button
          onClick={loading ? onCancel : handleSend} isDisabled={!loading && !request.url.trim()}
          px={compact ? 4 : 7} borderRadius="10px" fontSize="14px" fontWeight={600} flexShrink={0} ml={narrow ? 'auto' : 0}
          bg={loading ? '#dc2626' : !request.url.trim() ? 'rgba(124,106,247,0.3)' : C.pu} color="#fff"
          _hover={{ bg: loading ? '#b91c1c' : !request.url.trim() ? 'rgba(124,106,247,0.3)' : C.pu2 }}
          title={loading ? 'Cancel this request' : undefined}
        >
          {loading ? (compact ? '✕' : '✕ Cancel') : 'Send'}
        </Button>

        {/* Timeout control */}
        <Popover isOpen={showTimeout} onClose={() => setShowTimeout(false)} placement="bottom-end">
          <PopoverTrigger>
            <Button
              onClick={() => setShowTimeout(v => !v)}
              title={`Timeout: ${timeout}s`} aria-label={`Timeout ${timeout} seconds`}
              flexShrink={0} whiteSpace="nowrap" fontSize="11px" fontWeight={700}
              borderWidth="1px" borderColor={C.border}
              bg={showTimeout ? 'rgba(124,106,247,0.08)' : '#f8f8fc'}
              color={timeout !== 30 ? C.pu : '#64748b'}
            >
              {compact ? '⏱' : `⏱ ${timeout}s`}
            </Button>
          </PopoverTrigger>
          <PopoverContent w="200px" borderWidth="1.5px" borderColor={C.border} borderRadius="10px" boxShadow="0 8px 24px rgba(0,0,0,0.12)">
            <PopoverArrow />
            <PopoverBody p={3.5}>
              <Box fontSize="11px" fontWeight={700} color="#64748b" mb={2.5} textTransform="uppercase" letterSpacing=".05em">Request Timeout</Box>
              <Flex gap={1.5} mb={2.5}>
                {[15, 30, 60, 120, 300].map(s => (
                  <Button key={s} onClick={() => { handleTimeoutChange(s); setShowTimeout(false) }}
                    flex={1} size="xs" fontWeight={700}
                    borderWidth={timeout === s ? '1.5px' : '1px'}
                    borderColor={timeout === s ? C.pu : C.border}
                    bg={timeout === s ? 'rgba(124,106,247,0.1)' : '#f8f8fc'}
                    color={timeout === s ? C.pu : '#64748b'}
                  >
                    {s >= 60 ? `${s/60}m` : `${s}s`}
                  </Button>
                ))}
              </Flex>
              <Flex gap={2} align="center">
                <Input
                  type="number" min={1} max={3600}
                  value={timeout}
                  onChange={e => handleTimeoutChange(e.target.value)}
                  flex={1} size="sm" borderWidth="1.5px" borderColor={C.border} fontSize="13px" color="#1a1a2e"
                />
                <Box fontSize="12px" color="#64748b">seconds</Box>
                <Button onClick={() => setShowTimeout(false)} size="sm" bg={C.pu} color="#fff" fontWeight={700} _hover={{ bg: C.pu2 }}>
                  OK
                </Button>
              </Flex>
              <Box mt={2} fontSize="10px" color="#94a3b8">Saved automatically · Max 3600s (1hr)</Box>
            </PopoverBody>
          </PopoverContent>
        </Popover>

        <Button onClick={copyAsCurl} title="Copy as cURL" aria-label="Copy as cURL"
          flexShrink={0} fontSize="12px" fontWeight={700} transition="all .2s"
          borderWidth="1px" borderColor={copied ? 'rgba(22,163,74,0.3)' : C.border}
          bg={copied ? 'rgba(22,163,74,0.06)' : '#f8f8fc'} color={copied ? C.green : '#64748b'}
        >
          {copied ? '✓' : compact ? '📋' : '📋 cURL'}
        </Button>

        <Button onClick={onOpenCsvRunner} title="CSV Run (click again to minimize / restore)" aria-label="CSV Run"
          flexShrink={0} fontSize="13px" fontWeight={700}
          borderWidth="1.5px" borderColor={C.pu} bg="rgba(124,106,247,0.06)" color={C.pu}
        >
          {compact ? '📊' : '📊 CSV Run'}
        </Button>
      </Flex>

      {/* Tabs */}
      <Flex gap={1.5} px={compact ? 3 : 4} pt={1} pb={short ? 1.5 : 2.5} borderBottom={`1px solid ${C.border}`} flexShrink={0}
        overflowX="auto" whiteSpace="nowrap" sx={{ '&::-webkit-scrollbar': { height: '4px' } }}>
        {(() => {
          // Each tab shows whether it holds anything: a green dot = has data,
          // a hollow grey dot = empty. Body and Auth also name what's set.
          const kvCount = (rows) => (rows || []).filter(r => r.enabled && r.key).length
          const bt = request.bodyType || 'none'
          const bodyCount = bt === 'form' ? kvCount(request.formFields)
            : bt === 'multipart' ? (request.multipartFields || []).filter(f => f.enabled && f.key).length
            : (bt === 'json' || bt === 'raw') ? (String(request.body || '').trim() ? 1 : 0) : 0
          const a = request.auth || { type: 'none' }
          const authFilled = a.type === 'bearer' ? !!String(a.token || '').trim()
            : a.type === 'basic' ? !!String(a.username || '').trim()
            : a.type === 'apikey' ? !!String(a.key || '').trim() : false
          const AUTH_NAMES = { bearer: 'Bearer', basic: 'Basic', apikey: 'API key' }
          const tabs = [
            { key: 'params',  label: 'Params',  count: kvCount(request.params) },
            { key: 'headers', label: 'Headers', count: kvCount(request.headers) },
            { key: 'body',    label: 'Body',    count: bodyCount, tag: bodyCount ? { json: 'JSON', raw: 'RAW', form: `FORM ${bodyCount}`, multipart: `MULTIPART ${bodyCount}` }[bt] : null },
            { key: 'auth',    label: 'Auth',    count: authFilled ? 1 : 0, tag: authFilled ? AUTH_NAMES[a.type] : null,
              warn: a.type !== 'none' && !authFilled ? `${AUTH_NAMES[a.type] || a.type} chosen but not filled in` : null },
            { key: 'extract', label: '🔗 Extract', count: (request.extract || []).filter(r => r.varName).length },
          ]
          return tabs.map(({ key, label, count, tag, warn }) => {
            const has = count > 0
            const on = tab === key
            const name = label.replace('🔗 ', '')
            return (
              <Tooltip key={key} label={warn || (has ? `${name} has data` : `${name} is empty`)} hasArrow openDelay={350} fontSize="11px">
                <Button onClick={() => setTab(key)} size={short ? 'xs' : 'sm'} fontWeight={600} flexShrink={0} {...tabBtnProps(key)}
                  aria-label={`${name} — ${warn || (has ? 'has data' : 'empty')}`}>
                  <Circle aria-hidden="true" size="7px" mr={1.5} flexShrink={0}
                    bg={has ? 'green.400' : warn ? 'orange.400' : 'transparent'}
                    borderWidth={has || warn ? 0 : '1.5px'} borderColor="gray.300" />
                  {label}
                  {has && (
                    <Badge ml={1.5} fontSize="10px" borderRadius="full" px={1.5} textTransform="none"
                      colorScheme={on ? 'purple' : 'green'} variant="subtle">
                      {tag || count}
                    </Badge>
                  )}
                </Button>
              </Tooltip>
            )
          })
        })()}
      </Flex>

      {/* Tab content */}
      <Flex flex={1} overflow={tab === 'body' ? 'hidden' : 'auto'} px={compact ? 3 : 4} pt={short ? 2 : compact ? 3 : 4} pb={short ? 2 : compact ? 3 : 4} direction="column" minH={0}>
        {tab === 'params'  && <KeyValueEditor rows={request.params}  onChange={p => onUpdate({ ...request, params: p })} envVars={envVars} collectionVars={collectionVars} />}
        {tab === 'headers' && <KeyValueEditor rows={request.headers} onChange={h => onUpdate({ ...request, headers: h })} envVars={envVars} collectionVars={collectionVars} />}
        {tab === 'auth'    && <AuthEditor auth={request.auth} onChange={a => onUpdate({ ...request, auth: a })} envVars={envVars} collectionVars={collectionVars} onUpdateCollectionVar={onUpdateCollectionVar} />}
        {tab === 'extract' && <ExtractEditor extract={request.extract} onChange={ex => onUpdate({ ...request, extract: ex })} />}
        {tab === 'body' && (() => {
          const typeButtons = ['json', 'form', 'multipart', 'raw', 'none'].map(t => (
            <Button key={t} onClick={() => onUpdate({ ...request, bodyType: t })}
              size="xs" textTransform="uppercase" fontWeight="normal" flexShrink={0}
              borderWidth={request.bodyType === t ? '1.5px' : '1px'}
              borderColor={request.bodyType === t ? C.pu : C.border}
              bg={request.bodyType === t ? 'rgba(124,106,247,0.08)' : '#fff'}
              color={request.bodyType === t ? C.pu : '#64748b'}
            >
              {compact && t === 'multipart' ? 'multi' : t}
            </Button>
          ))
          const textBody = request.bodyType === 'json' || request.bodyType === 'raw'
          return (
            <Flex flex={1} direction="column" minH={0}>
              {textBody ? (
                // Raw / Tree, scrollable, {{vars}} green (set) / red (not set);
                // Beautify / Minify live in its toolbar
                <JsonBodyEditor
                  key={request.id}
                  leading={typeButtons}
                  value={request.body || ''}
                  onChange={body => onUpdate({ ...request, body })}
                  json={request.bodyType === 'json'}
                  envVars={envVars}
                  collectionVars={collectionVars}
                  onUpdateVar={onUpdateCollectionVar}
                  placeholder={request.bodyType === 'json' ? '{\n  "key": "value"\n}' : 'Request body'}
                />
              ) : (
                <>
                  <Flex gap={1.5} mb={3} flexShrink={0} align="center" wrap="wrap">{typeButtons}</Flex>
                  {/* the Body tab doesn't scroll itself (the JSON editor scrolls on
                      its own), so the form / multipart lists scroll here */}
                  <Box flex={1} minH={0} overflowY="auto" pr={1}>
                    {request.bodyType === 'form' && (
                      <KeyValueEditor rows={request.formFields || []} onChange={f => onUpdate({ ...request, formFields: f })} placeholder={['Field', 'Value']}
                        envVars={envVars} collectionVars={collectionVars} />
                    )}
                    {request.bodyType === 'multipart' && (
                      <MultipartEditor rows={request.multipartFields || []} onChange={f => onUpdate({ ...request, multipartFields: f })} />
                    )}
                  </Box>
                </>
              )}
            </Flex>
          )
        })()}
      </Flex>
    </Flex>
  )
}

// "https://x.com/storefront/content/usage/ADAEA1C9-…?a=1" → "content/usage".
// Skips segments that look like ids (UUIDs, numbers, long hex/tokens) and
// {{variables}}; falls back to the host name.
function nameFromUrl(raw) {
  let path = '', host = ''
  try { const u = new URL(String(raw).replace(/\{\{[^}]*\}\}/g, 'x')); path = u.pathname; host = u.hostname }
  catch { path = String(raw).split('?')[0].replace(/^[a-z]+:\/\/[^/]+/i, '') }
  const isId = (seg) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(seg)
    || /^\d+$/.test(seg) || /^[0-9a-f]{16,}$/i.test(seg) || /^[A-Za-z0-9_-]{24,}$/.test(seg) || /^x$/.test(seg)
  const segs = path.split('/').filter(Boolean).map(seg => { try { return decodeURIComponent(seg) } catch { return seg } })
  const named = segs.filter(seg => !isId(seg))
  const pick = named.slice(-2).join('/')
  return (pick || host || '').slice(0, 60)
}
