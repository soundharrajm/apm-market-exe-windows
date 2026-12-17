// ── Player page (top bar ▶ Player) ──
// Play any stream URL directly, without making an API request first: DASH,
// HLS, or a plain video / audio file. Clear streams play here; DRM streams use
// the player's 🔐 panel and open in Edge / Chrome / Safari (see MediaPlayer).
// Headers (e.g. a CDN token) can be typed or copied from the open request.
// The last URL / type / headers and recent streams are remembered.
import { useState, useEffect, useRef } from 'react'
import { Box, Flex, Text, Button, Input, Select, Textarea, Tooltip, IconButton } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { kindFromUrl, mediaKind, KIND_LABEL } from '../utils/media.js'
import MediaPlayer from './MediaPlayer.jsx'
import IsolatedPlayer from './IsolatedPlayer.jsx'

const PlayerHost = (props) => (typeof window !== 'undefined' && window.electronAPI?.playerIsolated ? <IsolatedPlayer {...props} /> : <MediaPlayer {...props} />)

const STATE_KEY = 'apm_player_page', RECENT_KEY = 'apm_player_recent', RECENT_MAX = 15
const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d } catch { return d } }
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)) } catch { /* ignore */ } }
const parseHeaders = (text) => {
  const out = {}
  String(text || '').split(/\r?\n/).forEach(line => {
    const i = line.indexOf(':')
    if (i > 0) { const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim(); if (k) out[k] = v }
  })
  return out
}
const shortName = (u) => { try { const p = new URL(u).pathname.split('/').filter(Boolean); return p.slice(-2).join('/') || u } catch { return u } }

export default function PlayerPage({ getRequestHeaders }) {
  const saved = load(STATE_KEY, {})
  const [url, setUrl] = useState(saved.url || '')
  const [type, setType] = useState(saved.type || 'auto')
  const [hdrText, setHdrText] = useState(saved.headers || '')
  const [showHdr, setShowHdr] = useState(!!saved.headers)
  const [recent, setRecent] = useState(() => load(RECENT_KEY, []))
  const [playing, setPlaying] = useState(null)   // { url, kind, headers, n }
  const [err, setErr] = useState('')
  const [note, setNote] = useState('')
  const urlRef = useRef(null)

  useEffect(() => { save(STATE_KEY, { url, type, headers: hdrText }) }, [url, type, hdrText])

  const kindOf = (u, t) => t !== 'auto' ? t : (kindFromUrl(u) || mediaKind(u) || null)
  const play = (u = url, t = type, h = hdrText) => {
    const clean = String(u || '').trim()
    setErr('')
    if (!/^https?:\/\//i.test(clean)) { setErr('Enter a stream URL starting with http:// or https://'); urlRef.current?.focus(); return }
    const kind = kindOf(clean, t)
    if (!kind) { setErr("Couldn't tell the stream type from the URL — pick DASH, HLS, Video or Audio."); return }
    setPlaying(p => ({ url: clean, kind, headers: parseHeaders(h), n: (p?.n || 0) + 1 }))
    const entry = { url: clean, type: t, headers: h, at: Date.now() }
    setRecent(r => { const next = [entry, ...r.filter(x => x.url !== clean)].slice(0, RECENT_MAX); save(RECENT_KEY, next); return next })
  }
  const useRequestHeaders = () => {
    const h = getRequestHeaders?.() || {}
    const lines = Object.entries(h).map(([k, v]) => `${k}: ${v}`)
    if (!lines.length) { setNote('The open request has no headers.'); return }
    setHdrText(lines.join('\n')); setShowHdr(true)
    setNote(`Copied ${lines.length} header${lines.length === 1 ? '' : 's'} from the open request.`)
  }
  useEffect(() => { if (!note) return; const t = setTimeout(() => setNote(''), 4000); return () => clearTimeout(t) }, [note])
  const autoKind = url.trim() ? kindOf(url.trim(), 'auto') : null
  const nHdr = Object.keys(parseHeaders(hdrText)).length

  return (
    <Flex direction="column" flex={1} minH={0} minW={0} overflowY="auto" bg="#F4F5FA" p={4} gap={3}>
      {/* stream + controls */}
      <Box bg="#fff" border={`1px solid ${C.border}`} borderRadius="10px" p={3}>
        <Flex gap={2} align="center" wrap="wrap">
          <Input ref={urlRef} value={url} onChange={e => setUrl(e.target.value)} placeholder="Stream URL — .mpd, .m3u8, .mp4, .mp3 …"
            onKeyDown={e => { if (e.key === 'Enter') play() }} flex="1 1 420px" h="38px" fontFamily={C.mono} fontSize="12.5px"
            borderColor="#D8DAE8" _focus={{ borderColor: C.pu, boxShadow: '0 0 0 3px rgba(124,106,247,0.15)' }} aria-label="Stream URL" autoFocus={!url} />
          <Select value={type} onChange={e => setType(e.target.value)} w="150px" h="38px" fontSize="12.5px" borderColor="#D8DAE8" aria-label="Stream type">
            <option value="auto">Auto{autoKind ? ` (${KIND_LABEL[autoKind] || autoKind})` : ''}</option>
            <option value="dash">DASH</option>
            <option value="hls">HLS</option>
            <option value="video">Video file</option>
            <option value="audio">Audio file</option>
          </Select>
          <Button onClick={() => play()} h="38px" px={6} bg={C.pu} color="#fff" fontWeight={700} _hover={{ opacity: 0.92 }}>▶ Play</Button>
        </Flex>
        <Flex mt={2} gap={2} align="center" wrap="wrap">
          <Button size="xs" variant="ghost" color="#475569" onClick={() => setShowHdr(v => !v)} aria-expanded={showHdr}>
            {showHdr ? '▾' : '▸'} Headers{nHdr ? ` (${nHdr})` : ''}
          </Button>
          {getRequestHeaders && (
            <Tooltip label="Copy the open request's headers (with variables filled in) — e.g. a CDN token" hasArrow fontSize="11px" openDelay={300}>
              <Button size="xs" variant="outline" borderColor={C.border} color="#475569" fontWeight="normal" onClick={useRequestHeaders}>⇣ Use the open request's headers</Button>
            </Tooltip>
          )}
          {note && <Text fontSize="11px" color={C.green}>{note}</Text>}
          {err && <Text fontSize="11.5px" color={C.red}>{err}</Text>}
          <Text ml="auto" fontSize="11px" color="#94a3b8">Clear streams play here · DRM streams: use 🔐 DRM in the player</Text>
        </Flex>
        {showHdr && (
          <Textarea mt={2} rows={3} value={hdrText} onChange={e => setHdrText(e.target.value)} resize="vertical"
            placeholder={'One per line, sent with the manifest and segments:\nAuthorization: Bearer …\nCookie: …'}
            fontFamily={C.mono} fontSize="12px" borderColor="#D8DAE8" aria-label="Stream request headers" />
        )}
      </Box>

      {/* recent streams */}
      {recent.length > 0 && (
        <Flex gap={1.5} wrap="wrap" align="center">
          <Text fontSize="11px" color="#94a3b8" mr={1}>Recent</Text>
          {recent.map(r => {
            const k = kindOf(r.url, r.type || 'auto')
            return (
              <Flex key={r.url} align="center" bg="#fff" border={`1px solid ${playing?.url === r.url ? C.pu : C.border}`} borderRadius="14px" pl={2.5} pr={0.5} h="26px" maxW="360px">
                <Box as="button" type="button" onClick={() => { setUrl(r.url); setType(r.type || 'auto'); setHdrText(r.headers || ''); play(r.url, r.type || 'auto', r.headers || '') }}
                  title={r.url} display="flex" alignItems="center" gap={1.5} minW={0}>
                  {k && <Text as="span" fontSize="9.5px" fontWeight={700} color={C.pu} fontFamily={C.mono}>{KIND_LABEL[k] || k}</Text>}
                  <Text as="span" fontSize="11.5px" color="#334155" noOfLines={1}>{shortName(r.url)}</Text>
                </Box>
                <IconButton aria-label="Remove from recent" icon={<span>✕</span>} size="xs" variant="ghost" color="#94a3b8" minW="20px" h="20px" ml={0.5}
                  onClick={() => setRecent(list => { const next = list.filter(x => x.url !== r.url); save(RECENT_KEY, next); return next })} />
              </Flex>
            )
          })}
        </Flex>
      )}

      {/* the player */}
      {playing ? (
        <Box bg="#fff" border={`1px solid ${C.border}`} borderRadius="10px" p={3}>
          <Flex mb={2} gap={2} align="center" minW={0}>
            <Text fontSize="10px" fontWeight={700} color={C.pu} fontFamily={C.mono}>{KIND_LABEL[playing.kind] || playing.kind}</Text>
            <Text fontSize="11.5px" color="#64748b" fontFamily={C.mono} noOfLines={1} title={playing.url}>{playing.url}</Text>
          </Flex>
          <PlayerHost key={`${playing.url}#${playing.n}`} url={playing.url} kind={playing.kind} requestHeaders={playing.headers} licenceHints={[]} streamPath="" />
        </Box>
      ) : (
        <Flex direction="column" align="center" justify="center" flex={1} minH="220px" color="#94a3b8" gap={1.5} border="1.5px dashed #D8DAE8" borderRadius="10px">
          <Text fontSize="28px" lineHeight={1}>▶</Text>
          <Text fontSize="13px" fontWeight={600} color="#64748b">Paste a stream URL and press Play</Text>
          <Text fontSize="11.5px">DASH (.mpd) · HLS (.m3u8) · MP4 / WebM · MP3 / AAC</Text>
        </Flex>
      )}
    </Flex>
  )
}
