import { useEffect, useRef, useState } from 'react'
import { Box, Flex, Text, Button, Select, Checkbox, Input } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { KIND_LABEL, detectDrm, KEY_SYSTEMS, guessKeySystem, DRM_ATTEMPT_KEY, DRM_BLOCKED_KEY, readJson, writeJson } from '../utils/media.js'

// Plays an HLS (.m3u8) / DASH (.mpd) manifest or a plain video/audio file.
//
//  • HLS + DASH use Shaka Player, loaded the first time something is played
//    (not at startup). Video decoding runs in the browser's media pipeline,
//    off the UI thread, so the rest of the app stays responsive.
//  • The request's own headers (Authorization, tokens…) can be sent with the
//    manifest and segment requests -- many CDNs need them.
//  • Quality: Auto (adaptive) or a fixed rendition; live stats underneath.
//  • Pauses automatically when its tab/panel is hidden.
//  • DRM: a licence-server URL can be given (Widevine / PlayReady / ClearKey).
//    Note: the standard Electron build has no Widevine decryption module, so
//    Widevine-protected streams usually can't play here (ClearKey can).

const SKIP_HEADERS = /^(content-type|content-length|host|connection|accept-encoding|cookie|origin|referer|transfer-encoding|expect)$/i

// ── DRM safety ────────────────────────────────────────────────────────────
// Starting a DRM system the app can't support can crash the whole page on
// Windows (PlayReady goes through Windows Media Foundation). So: only ONE key
// system is ever tried, it's checked safely first, and a crash during a DRM
// start is remembered (localStorage) so it isn't retried automatically.
// Safe capability check: asks the browser whether it has a decryption
// module for this key system without starting playback.
// ── EME guard ─────────────────────────────────────────────────────────────
// Every DRM start in the browser goes through navigator.requestMediaKeySystemAccess.
// We wrap it ONCE: unless the user entered a licence URL, NO key system may be
// started (the player then reports "DRM-protected" instead of probing systems
// itself -- probing Windows' PlayReady is what crashed the page, even for
// manifests that don't declare their DRM). With a licence URL, only the one
// chosen key system is allowed.
const realRequestMKSA = typeof navigator !== 'undefined' && navigator.requestMediaKeySystemAccess
  ? navigator.requestMediaKeySystemAccess.bind(navigator) : null
let allowedKeySystem = null
if (realRequestMKSA) {
  try {
    navigator.requestMediaKeySystemAccess = (ks, cfg) => (allowedKeySystem && ks === allowedKeySystem
      ? realRequestMKSA(ks, cfg)
      : Promise.reject(new DOMException(`DRM key system ${ks} is not enabled in API Market`, 'NotSupportedError')))
  } catch { /* read-only in some environments -- the other safeguards still apply */ }
}

async function probeKeySystem(ksId) {
  if (!realRequestMKSA) return false
  const config = [{
    initDataTypes: ['cenc'],
    videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }],
    audioCapabilities: [{ contentType: 'audio/mp4; codecs="mp4a.40.2"' }],
  }]
  try {
    const timeout = new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), 5000))
    await Promise.race([realRequestMKSA(ksId, config), timeout])
    return true
  } catch { return false }
}

let shakaPromise = null
const loadShaka = () => {
  if (!shakaPromise) {
    // the package's main entry (= its compiled UMD build); see vite.config.js
    // for how a missing install is handled
    shakaPromise = import('shaka-player').then(m => {
      if (m?.__missing || m?.default?.__missing) throw new Error('shaka-player is not installed')
      // the compiled build is UMD -- depending on the bundler the namespace
      // arrives as default, default.shaka, .shaka, the module, or a global
      const shaka = [m?.default, m?.default?.shaka, m?.shaka, m, globalThis.shaka].find(x => x && x.Player)
      if (!shaka) throw new Error('shaka-player loaded but its Player was not found')
      shaka.polyfill.installAll()
      return shaka
    }).catch(e => { shakaPromise = null; throw e })
  }
  return shakaPromise
}

// Does this MP4 segment carry encrypted media? Walks the top-level boxes and
// looks inside everything except the media data (mdat) for the boxes that
// only encrypted (CENC / CBCS) content has. Used BEFORE a segment is handed
// to the browser's decoder: encrypted samples without a decryption module
// are what crashed the app, even when the manifest doesn't mention DRM.
const ENC_BOXES = ['encv', 'enca', 'tenc', 'pssh', 'senc', 'sinf'].map(t => [...t].map(c => c.charCodeAt(0)))
export function looksEncrypted(data) {
  let u8
  try { u8 = data instanceof Uint8Array ? data : ArrayBuffer.isView(data) ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : new Uint8Array(data) } catch { return false }
  const n = u8.length
  const scan = (from, to) => {
    for (let i = from; i + 4 <= to; i++) {
      for (const b of ENC_BOXES) if (u8[i] === b[0] && u8[i + 1] === b[1] && u8[i + 2] === b[2] && u8[i + 3] === b[3]) return true
    }
    return false
  }
  let off = 0, boxes = 0
  while (off + 8 <= n && boxes++ < 64) {
    let size = ((u8[off] << 24) >>> 0) + (u8[off + 1] << 16) + (u8[off + 2] << 8) + u8[off + 3]
    const type = String.fromCharCode(u8[off + 4], u8[off + 5], u8[off + 6], u8[off + 7])
    let head = 8
    if (size === 1 && off + 16 <= n) { size = Number(new DataView(u8.buffer, u8.byteOffset + off + 8, 8).getBigUint64(0)); head = 16 }
    else if (size === 0) size = n - off
    if (size < head || !/^[\x20-\x7e]{4}$/.test(type)) return off === 0 ? scan(0, Math.min(n, 262144)) : false   // not MP4 boxes (e.g. MPEG-TS)
    if (type !== 'mdat' && scan(off + head, Math.min(n, off + size))) return true
    off += size
  }
  return false
}

const fmtBits = (b) => (!b || !isFinite(b) ? '—' : b >= 1e6 ? `${(b / 1e6).toFixed(2)} Mbps` : `${Math.round(b / 1e3)} kbps`)

function explain(err, shaka) {
  const code = err?.code
  const data = err?.data || []
  const E = shaka?.util?.Error?.Code || {}
  if (code === E.BAD_HTTP_STATUS || code === 1001) return `The server answered ${data[1] ?? 'an error'} for ${String(data[0] || 'a stream file').slice(0, 140)} — check the URL, token or headers.`
  if (code === E.HTTP_ERROR || code === 1002) return 'Network error while fetching the stream (offline, DNS, TLS or blocked).'
  if (code === E.TIMEOUT || code === 1003) return 'The stream server timed out.'
  if (code === 6010 || code === 6003 || code === 6002) return 'This stream is encrypted (DRM) and no licence server is set — playback was stopped safely. Widevine / PlayReady streams need a DRM-enabled build; ClearKey streams can play with a licence URL under 🔐 DRM.'
  if (code === E.REQUESTED_KEY_SYSTEM_CONFIG_UNAVAILABLE || code === 6001) return 'This stream is DRM-protected and this app cannot decrypt it (the standard desktop build has no Widevine module). ClearKey streams can play with a licence URL.'
  if (code === E.NO_LICENSE_SERVER_GIVEN || code === 6012) return 'This stream is DRM-protected — enter its licence server URL under "DRM".'
  if (code === E.LICENSE_REQUEST_FAILED || code === 6007) return 'The DRM licence request failed (check the licence URL / token).'
  if (code === E.LICENSE_RESPONSE_REJECTED || code === 6008) return 'The DRM licence server rejected the request.'
  if (code === E.CONTENT_UNSUPPORTED_BY_BROWSER || code === 4032) return 'The codecs in this stream are not supported here (e.g. HEVC/Dolby on this build).'
  if (code >= 4000 && code < 5000) return `The manifest could not be read (Shaka error ${code}). Is this really an ${'HLS/DASH'} manifest?`
  return `Playback error${code ? ` ${code}` : ''}: ${err?.message || 'unknown'}`
}

// manifestText: the manifest body when we already have it (the response itself)
export default function MediaPlayer({ url, kind, requestHeaders, manifestText }) {
  const videoRef = useRef(null)
  const boxRef = useRef(null)
  const playerRef = useRef(null)
  const shakaRef = useRef(null)
  const [state, setState] = useState('idle')      // idle | loading | ready | error
  const [error, setError] = useState('')
  const [tracks, setTracks] = useState([])
  const [quality, setQuality] = useState('auto')
  const [stats, setStats] = useState(null)
  const [sendHeaders, setSendHeaders] = useState(true)
  const [showDrm, setShowDrm] = useState(false)
  const [licence, setLicence] = useState('')            // applied value (reloads the stream)
  const [licenceDraft, setLicenceDraft] = useState('')  // what's typed
  const [reloadKey, setReloadKey] = useState(0)
  // compact player window; S / M / L remembered (fullscreen + picture-in-
  // picture are still in the video's own controls)
  const [size, setSize] = useState(() => { try { return localStorage.getItem('apm_player_size') || 'S' } catch { return 'S' } })
  useEffect(() => { try { localStorage.setItem('apm_player_size', size) } catch { /* ignore */ } }, [size])
  const playerW = { S: '480px', M: '720px', L: '100%' }[size] || '480px'
  const [drmInfo, setDrmInfo] = useState(null)     // detected DRM system (blocks loading until a licence URL is set)
  const [keySystem, setKeySystem] = useState('widevine')
  const [keySystemTouched, setKeySystemTouched] = useState(false)
  useEffect(() => { if (!keySystemTouched) setKeySystem(guessKeySystem(licenceDraft)) }, [licenceDraft, keySystemTouched])
  const streaming = kind === 'hls' || kind === 'dash'

  // (re)load whenever the source or options change
  useEffect(() => {
    let cancelled = false
    const video = videoRef.current
    setError(''); setTracks([]); setQuality('auto'); setStats(null)
    if (!url || !video) return
    if (!streaming) {
      setState('ready')
      video.src = url
      return () => { video.removeAttribute('src'); video.load() }
    }
    setState('loading')
    setDrmInfo(null)
    let encryptedSeen = false
    ;(async () => {
      try {
        const extraHdrs = {}
        if (sendHeaders) Object.entries(requestHeaders || {}).forEach(([k, v]) => { if (k && v != null && !SKIP_HEADERS.test(k)) extraHdrs[k] = String(v) })
        // Read the manifest first: if it's DRM-protected and no licence URL
        // is set, explain that instead of starting the browser's DRM
        // machinery (which this desktop build can't satisfy and which can
        // take the whole page down).
        if (!licence) {
          let text = manifestText
          if (!text) {
            try {
              const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000)
              const r = await fetch(url, { headers: extraHdrs, signal: ctl.signal }); clearTimeout(tm)
              text = (await r.text()).slice(0, 2_000_000)
            } catch { text = '' }
          }
          if (cancelled) return
          const drm = detectDrm(text, kind)
          if (drm) { setDrmInfo(drm); setState('error'); return }
        }
        const ks = KEY_SYSTEMS[keySystem] || KEY_SYSTEMS.widevine
        if (licence) {
          const blocked = readJson(DRM_BLOCKED_KEY) || {}
          if (blocked[keySystem]) {
            setError(`${ks.label} DRM crashed this app before, so it isn't started again. This desktop build has no ${ks.label} decryption module — Widevine needs a DRM-enabled Electron build (e.g. castlabs "Electron for Content Security").`)
            setState('error'); return
          }
          if (!(await probeKeySystem(ks.id))) {
            if (cancelled) return
            setError(`This desktop build has no ${ks.label} decryption module, so it can't play this stream. ${keySystem === 'widevine' ? 'Widevine needs a DRM-enabled Electron build (e.g. castlabs "Electron for Content Security").' : ''}`.trim())
            setState('error'); return
          }
          if (cancelled) return
          writeJson(DRM_ATTEMPT_KEY, { ks: keySystem, url, at: Date.now() })   // cleared below; survives only if we crash
          allowedKeySystem = ks.id
        }
        if (!licence) allowedKeySystem = null   // no licence → no DRM system can start
        const shaka = await loadShaka()
        if (cancelled) return
        shakaRef.current = shaka
        if (!shaka.Player.isBrowserSupported()) throw new Error('This browser cannot play HLS/DASH (no Media Source Extensions).')
        const player = new shaka.Player()
        playerRef.current = player
        await player.attach(video)
        const extra = {}
        if (sendHeaders) Object.entries(requestHeaders || {}).forEach(([k, v]) => { if (k && v != null && !SKIP_HEADERS.test(k)) extra[k] = String(v) })
        player.getNetworkingEngine().registerRequestFilter((type, req) => {
          const isLicence = type === shaka.net.NetworkingEngine.RequestType.LICENSE
          if (!isLicence || licence) Object.assign(req.headers, extra)
        })
        const lic = licence.trim()
        player.configure({
          streaming: { bufferingGoal: 30, rebufferingGoal: 2 },
          // exactly ONE key system -- never let the player probe the others
          ...(lic ? { drm: { servers: { [ks.id]: lic }, preferredKeySystems: [ks.id] } } : {}),
        })
        // Stop BEFORE encrypted segments reach the decoder (unless a licence
        // is set): the manifest may not declare its DRM, the segments do.
        if (!lic) {
          player.getNetworkingEngine().registerResponseFilter((type, resp) => {
            if (type !== shaka.net.NetworkingEngine.RequestType.SEGMENT || encryptedSeen) return
            if (looksEncrypted(resp.data)) { encryptedSeen = true; throw new Error('APM: encrypted segment blocked') }
          })
        }
        const onEncrypted = () => {
          if (cancelled) return
          setDrmInfo('encrypted segments (CENC)'); setError(''); setState('error')
          const p = playerRef.current; playerRef.current = null
          if (p) p.destroy().catch(() => {})
        }
        player.addEventListener('error', ev => { if (cancelled) return; if (encryptedSeen) { onEncrypted(); return } try { setError(explain(ev.detail, shaka)) } catch { setError('Playback error') } setState('error') })
        player.addEventListener('variantchanged', () => refreshTracks())
        player.addEventListener('adaptation', () => refreshTracks())
        await player.load(url)
        writeJson(DRM_ATTEMPT_KEY, null)
        if (cancelled) return
        refreshTracks()
        setState('ready')
      } catch (e) {
        writeJson(DRM_ATTEMPT_KEY, null)
        if (cancelled || e?.code === 7000) return   // 7000 = load interrupted by a newer load
        if (encryptedSeen) { setDrmInfo('encrypted segments (CENC)'); setState('error'); return }
        setError(e?.code ? explain(e, shakaRef.current) : /Failed to fetch dynamically imported module|Cannot find module|shaka-player/i.test(String(e?.message))
          ? 'The video player library is not installed yet — run "npm install" in the project folder, then restart the app.'
          : String(e?.message || e))
        setState('error')
      }
    })()
    function refreshTracks() {
      const p = playerRef.current
      if (!p) return
      const vt = p.getVariantTracks().filter(t => t.height || t.bandwidth)
      const byHeight = new Map()
      vt.forEach(t => { const k = `${t.height || 0}p`; if (!byHeight.has(k) || byHeight.get(k).bandwidth < t.bandwidth) byHeight.set(k, t) })
      setTracks([...byHeight.values()].sort((a, b) => (b.height || 0) - (a.height || 0) || b.bandwidth - a.bandwidth))
    }
    return () => {
      cancelled = true
      allowedKeySystem = null
      const p = playerRef.current
      playerRef.current = null
      if (p) p.destroy().catch(() => {})
    }
  }, [url, kind, sendHeaders, licence, keySystem, reloadKey]) // eslint-disable-line react-hooks/exhaustive-deps

  // live stats, once a second while visible
  useEffect(() => {
    const id = setInterval(() => {
      const v = videoRef.current
      if (!v || document.hidden || !boxRef.current?.offsetParent) return
      const p = playerRef.current
      const s = p ? p.getStats() : null
      let ahead = 0
      for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) >= v.currentTime) ahead = v.buffered.end(i) - v.currentTime
      setStats({
        res: v.videoWidth ? `${v.videoWidth}×${v.videoHeight}` : '—',
        bitrate: s ? fmtBits(s.streamBandwidth) : '—',
        net: s ? fmtBits(s.estimatedBandwidth) : '—',
        buffer: `${ahead.toFixed(1)}s`,
        dropped: s ? s.droppedFrames : (v.getVideoPlaybackQuality?.().droppedVideoFrames ?? 0),
        live: p ? p.isLive() : false,
      })
    }, 1000)
    return () => clearInterval(id)
  }, [])

  // pause when the panel is hidden (another tab, another view)
  useEffect(() => {
    const el = boxRef.current
    if (!el || typeof IntersectionObserver === 'undefined') return
    const io = new IntersectionObserver(([e]) => { if (!e.isIntersecting) videoRef.current?.pause() })
    io.observe(el)
    return () => io.disconnect()
  }, [])

  const pickQuality = (val) => {
    setQuality(val)
    const p = playerRef.current
    if (!p) return
    if (val === 'auto') { p.configure({ abr: { enabled: true } }); return }
    const t = tracks.find(x => String(x.id) === val)
    if (t) { p.configure({ abr: { enabled: false } }); p.selectVariantTrack(t, true) }
  }

  return (
    <Box ref={boxRef}>
      <Flex align="flex-start" gap={2}>
      <Box position="relative" bg="#000" borderRadius="8px" overflow="hidden" w={kind === 'audio' ? '100%' : playerW} maxW="100%" flexShrink={1}
        boxShadow="0 4px 16px rgba(0,0,0,0.12)">
        {kind === 'audio'
          ? <Box as="audio" ref={videoRef} controls w="100%" display="block" />
          : <Box as="video" ref={videoRef} controls playsInline w="100%" maxH={size === 'L' ? '60vh' : 'none'} display="block" bg="#000" style={{ aspectRatio: '16 / 9' }} />}
        {state === 'loading' && (
          <Flex position="absolute" inset={0} align="center" justify="center" color="#fff" fontSize="12px" bg="rgba(0,0,0,0.35)" pointerEvents="none">
            Loading {KIND_LABEL[kind] || ''} stream…
          </Flex>
        )}
      </Box>
      {kind !== 'audio' && (
        <Flex direction="column" gap={1} flexShrink={0}>
          {['S', 'M', 'L'].map(k => (
            <Button key={k} size="xs" w="26px" h="22px" minW="26px" px={0} fontSize="10px" onClick={() => setSize(k)}
              fontWeight={size === k ? 700 : 'normal'} variant="outline" bg={size === k ? 'rgba(124,106,247,0.1)' : '#fff'}
              borderColor={size === k ? C.pu : C.border} color={size === k ? C.pu : '#94a3b8'}
              title={{ S: 'Small player (480 px)', M: 'Medium player (720 px)', L: 'Large — full panel width' }[k]}>{k}</Button>
          ))}
        </Flex>
      )}
      </Flex>

      {drmInfo && !error && (
        <Box mt={2} px={3} py={2.5} bg="#fffbeb" border="1px solid rgba(217,119,6,0.35)" borderRadius="6px">
          <Text fontSize="12px" color="#92400e" fontWeight={700}>🔐 This stream is DRM-protected ({drmInfo})</Text>
          <Text fontSize="11.5px" color="#92400e" mt={1}>
            It needs a licence server to play, and the standard desktop build has no Widevine module, so Widevine / PlayReady streams usually can't play here.
            A ClearKey stream can play once you enter its licence URL under 🔐 DRM.
          </Text>
          <Flex gap={2} mt={2}>
            <Button size="xs" variant="outline" borderColor="rgba(217,119,6,0.4)" color="#92400e" onClick={() => setShowDrm(true)}>Enter licence URL</Button>
          </Flex>
        </Box>
      )}
      {error && (
        <Box mt={2} px={3} py={2} bg="#fef2f2" border="1px solid rgba(220,38,38,0.25)" borderRadius="6px">
          <Text fontSize="12px" color={C.red} fontWeight={600}>✗ {error}</Text>
          <Button mt={1.5} size="xs" variant="outline" borderColor="rgba(220,38,38,0.3)" color={C.red} onClick={() => setReloadKey(k => k + 1)}>↻ Try again</Button>
        </Box>
      )}

      <Flex mt={2} align="center" gap={3} wrap="wrap" fontSize="11px" color="#64748b">
        {streaming && (
          <Flex align="center" gap={1.5}>
            <Text>Quality</Text>
            <Select size="xs" w="150px" value={quality} onChange={e => pickQuality(e.target.value)} bg="#fff" borderRadius="5px" isDisabled={!tracks.length}>
              <option value="auto">Auto (adaptive)</option>
              {tracks.map(t => <option key={t.id} value={String(t.id)}>{t.height ? `${t.height}p` : 'audio'} · {fmtBits(t.bandwidth)}</option>)}
            </Select>
          </Flex>
        )}
        {streaming && (
          <Checkbox size="sm" colorScheme="purple" isChecked={sendHeaders} onChange={e => setSendHeaders(e.target.checked)}>
            <Text fontSize="11px" color="#64748b" title="Send this request's headers (Authorization, tokens…) with the manifest and segment requests">Send request headers</Text>
          </Checkbox>
        )}
        {streaming && (
          <Button size="xs" variant="ghost" color="#64748b" fontWeight="normal" onClick={() => setShowDrm(v => !v)}>🔐 DRM {showDrm ? '▴' : '▾'}</Button>
        )}
        {stats && (
          <Text fontFamily={C.mono} ml="auto" whiteSpace="nowrap" title="Resolution · stream bitrate · measured bandwidth · buffered ahead · dropped frames">
            {stats.live ? '🔴 LIVE · ' : ''}{stats.res} · {stats.bitrate} · net {stats.net} · buffer {stats.buffer}{stats.dropped ? ` · dropped ${stats.dropped}` : ''}
          </Text>
        )}
      </Flex>
      {showDrm && streaming && (
        <Flex mt={2} gap={2} align="center">
          <Select size="xs" h="26px" w="120px" flexShrink={0} value={keySystem} bg="#fff" borderRadius="5px" fontSize="11px"
            onChange={e => { setKeySystemTouched(true); setKeySystem(e.target.value) }} title="Which DRM system the licence server is for (only this one is tried)">
            {Object.entries(KEY_SYSTEMS).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
          </Select>
          <Input size="xs" h="26px" value={licenceDraft} onChange={e => setLicenceDraft(e.target.value)} placeholder="Licence server URL — press Enter to apply"
            onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') setLicence(licenceDraft.trim()) }} fontFamily={C.mono} fontSize="11px" bg="#fff" />
          {licence && <Text fontSize="10px" color={C.green} whiteSpace="nowrap">✓ applied</Text>}
        </Flex>
      )}
    </Box>
  )
}
