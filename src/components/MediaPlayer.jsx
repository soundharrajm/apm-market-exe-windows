import { useEffect, useRef, useState } from 'react'
import { Box, Flex, Text, Button, Select, Checkbox, Input, Textarea } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { KIND_LABEL, detectDrm, KEY_SYSTEMS, guessKeySystem, DRM_ATTEMPT_KEY, DRM_BLOCKED_KEY, readJson, writeJson, pickLicence, parseLadder, codecName, channelsName } from '../utils/media.js'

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

// ── DRM player window (Widevine / PlayReady / FairPlay) ──
// This app has no DRM decryption module, so DRM streams open in a browser
// that has one (Edge / Chrome / Safari) -- with every request still sent
// through the app. ClearKey still plays here. Settings are kept per stream.
const DRM_CHOICES = [
  { id: 'widevine',  label: 'Widevine' },
  { id: 'playready', label: 'PlayReady' },
  { id: 'fairplay',  label: 'FairPlay' },
  { id: 'clearkey',  label: 'ClearKey (plays here)' },
]
const DRM_CFG_KEY = 'apm_drm_cfg'
const streamKey = (u) => String(u || '').split('?')[0]
const loadDrmCfg = (u) => { try { return (JSON.parse(localStorage.getItem(DRM_CFG_KEY) || '{}') || {})[streamKey(u)] || null } catch { return null } }
const saveDrmCfg = (u, cfg) => {
  try {
    const all = JSON.parse(localStorage.getItem(DRM_CFG_KEY) || '{}') || {}
    all[streamKey(u)] = { ...cfg, at: Date.now() }
    const keys = Object.keys(all).sort((a, b) => (all[b].at || 0) - (all[a].at || 0))
    keys.slice(50).forEach(k => delete all[k])   // keep the 50 most recent streams
    localStorage.setItem(DRM_CFG_KEY, JSON.stringify(all))
  } catch { /* ignore */ }
}
const parseHeaderLines = (text) => {
  const out = {}
  String(text || '').split(/\r?\n/).forEach(line => {
    const i = line.indexOf(':')
    if (i > 0) { const k = line.slice(0, i).trim(), v = line.slice(i + 1).trim(); if (k) out[k] = v }
  })
  return out
}
// The player usually runs in an isolated frame with no access to the app, so
// it asks the parent (IsolatedPlayer) by message; in the main window or the
// player window it calls the app directly.
const drmApi = (() => {
  if (typeof window === 'undefined') return null
  if (window.electronAPI?.drmPlayer) return window.electronAPI.drmPlayer
  if (window.parent && window.parent !== window) {
    const call = (fn, arg) => new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2)
      const onMsg = (e) => {
        if (e.source !== window.parent || e.data?.type !== 'apm-drm-reply' || e.data.id !== id) return
        window.removeEventListener('message', onMsg); clearTimeout(t); resolve(e.data.result)
      }
      const t = setTimeout(() => { window.removeEventListener('message', onMsg); resolve(fn === 'open' ? { ok: false, message: 'The app did not answer.' } : null) }, 15000)
      window.addEventListener('message', onMsg)
      window.parent.postMessage({ type: 'apm-drm-call', id, fn, arg: arg ? JSON.parse(JSON.stringify(arg)) : undefined }, '*')
    })
    return { open: (cfg) => call('open', cfg), browsers: () => call('browsers'), session: (cfg) => call('session', cfg) }
  }
  return null
})()

const guessFromDetected = (info, isMac) => {
  const t = String(info || '')
  if (/FairPlay/i.test(t) && isMac) return 'fairplay'
  if (/ClearKey/i.test(t) && !/Widevine|PlayReady/i.test(t)) return 'clearkey'
  if (/PlayReady/i.test(t) && !/Widevine/i.test(t)) return 'playready'
  return 'widevine'
}

// manifestText: the manifest body when we already have it (the response itself)
export default function MediaPlayer({ url, kind, requestHeaders, manifestText, licenceHints = [], streamPath = '' }) {
  const videoRef = useRef(null)
  const boxRef = useRef(null)
  const playerRef = useRef(null)
  const shakaRef = useRef(null)
  const [state, setState] = useState('idle')      // idle | loading | ready | error
  const [error, setError] = useState('')
  const [tracks, setTracks] = useState([])
  // bitrate ladder: read from the manifest (so it also shows for DRM streams),
  // or from the player's own list when the manifest wasn't read
  const [ladder, setLadder] = useState(null)
  const [showLadder, setShowLadder] = useState(false)
  const [active, setActive] = useState(null)   // { height, bandwidth } playing now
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

  // DRM player window settings (per stream, remembered)
  const isMac = /Mac/i.test(navigator.platform || navigator.userAgent || '')
  const hasDrmWindow = !!drmApi
  const [drm, setDrm] = useState(() => loadDrmCfg(url) || { keySystem: '', licenceUrl: '', licenceHeaders: '', certUrl: '' })
  const [drmOpenMsg, setDrmOpenMsg] = useState(null)   // { ok, text }
  const [browsers, setBrowsers] = useState(null)
  useEffect(() => { setDrm(loadDrmCfg(url) || { keySystem: '', licenceUrl: '', licenceHeaders: '', certUrl: '' }); setDrmOpenMsg(null) }, [url])
  useEffect(() => { if (hasDrmWindow) drmApi.browsers().then(b => b && setBrowsers(b)).catch(() => {}) }, [hasDrmWindow])
  const drmKs = drm.keySystem || guessFromDetected(drmInfo, isMac)
  const setDrmField = (k, v) => setDrm(d => { const n = { ...d, [k]: v }; saveDrmCfg(url, n); return n })
  // Licence / certificate URL found in the API response (e.g. the authorize
  // call): filled in automatically unless you've typed your own; changing
  // the DRM system swaps to that system's URL. Shows which field it came from.
  const autoRef = useRef({ lic: null, licPath: '', cert: null, certPath: '' })
  const licOptions = (licenceHints || []).filter(h => !h.isCert)
  useEffect(() => {
    const a = autoRef.current
    const lic = pickLicence(licenceHints, drmKs, streamPath)
    if (lic && (!drm.licenceUrl || drm.licenceUrl === a.lic) && drm.licenceUrl !== lic.url) { a.lic = lic.url; a.licPath = lic.path; setDrmField('licenceUrl', lic.url) }
    else if (lic && drm.licenceUrl === lic.url) { a.lic = lic.url; a.licPath = lic.path }
    if (drmKs === 'fairplay') {
      const cert = pickLicence(licenceHints, 'fairplay', streamPath, true)
      if (cert && (!drm.certUrl || drm.certUrl === a.cert) && drm.certUrl !== cert.url) { a.cert = cert.url; a.certPath = cert.path; setDrmField('certUrl', cert.url) }
    }
  }, [url, drmKs, licenceHints]) // eslint-disable-line react-hooks/exhaustive-deps
  const browserFor = (ks) => {
    if (!browsers) return null
    if (ks === 'fairplay') return isMac && browsers.safari ? 'Safari' : null
    if (ks === 'playready') return browsers.platform === 'win32' && browsers.edge ? 'Edge' : null
    if (browsers.platform === 'win32' && browsers.edge) return 'Edge'
    return browsers.chrome ? 'Chrome' : browsers.edge ? 'Edge' : null
  }
  const openDrmWindow = async () => {
    setDrmOpenMsg(null)
    if (drmKs === 'clearkey') { setKeySystemTouched(true); setKeySystem('clearkey'); setLicence(drm.licenceUrl.trim()); setLicenceDraft(drm.licenceUrl.trim()); return }
    const headers = {}
    if (sendHeaders) Object.entries(requestHeaders || {}).forEach(([k, v]) => { if (k && v != null && !SKIP_HEADERS.test(k)) headers[k] = String(v) })
    // licence servers often accept only their own site: pass the request's
    // Origin / Referer on to the licence call (your own lines win)
    const siteHdrs = {}
    Object.entries(requestHeaders || {}).forEach(([k, v]) => { if (/^(origin|referer)$/i.test(k) && v) siteHdrs[k] = String(v) })
    // {{variables}} are filled in by the app (here directly, or by the frame's parent)
    const R = typeof window.__apmResolve === 'function' ? window.__apmResolve : (x) => x
    const licHdrs = {}
    Object.entries({ ...siteHdrs, ...parseHeaderLines(drm.licenceHeaders) }).forEach(([k, v]) => { licHdrs[R(k)] = R(v) })
    const r = await drmApi.open({
      url, kind, keySystem: drmKs, licenceUrl: R(drm.licenceUrl), certUrl: R(drm.certUrl),
      headers, licenceHeaders: licHdrs, licenceUseApiHeaders: !!drm.licenceUseApiHeaders, title: streamKey(url).split('/').slice(-2).join('/'),
    }).catch(e => ({ ok: false, message: e?.message || String(e) }))
    setDrmOpenMsg(r?.ok
      ? { ok: true, text: `Opened in ${r.browser}. Every request it makes goes through API Market — open the Network log to see them.` }
      : { ok: false, text: r?.message || 'Could not open the player window.' })
  }

  // (re)load whenever the source or options change
  useEffect(() => {
    let cancelled = false
    const video = videoRef.current
    setError(''); setTracks([]); setQuality('auto'); setStats(null); setLadder(null); setActive(null)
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
        // Send the player's requests through the app (desktop): the page can't
        // fetch most CDNs itself (CORS -> "network error"), and this way they
        // leave from the app with the request's headers and show in the Network log.
        let px = null
        try { px = drmApi?.session ? await drmApi.session({ headers: extraHdrs }) : null } catch { px = null }
        if (!px || typeof px.base !== 'string' || typeof px.token !== 'string') px = null   // older app files: fetch directly
        if (cancelled) return
        // on the app's own player page, forward through its own origin
        // (apm-player://app/__px/…): same-origin, so no CORS / local-network block
        const pxBase = px ? (location.protocol === 'apm-player:' ? `${location.origin}/__px` : px.base) : ''
        const viaApp = (u, k) => (px && /^https?:\/\//i.test(u) && !u.startsWith(pxBase)) ? `${pxBase}/x/${px.token}?k=${k}&u=${encodeURIComponent(u)}` : u
        // Read the manifest first: if it's DRM-protected and no licence URL
        // is set, explain that instead of starting the browser's DRM
        // machinery (which this desktop build can't satisfy and which can
        // take the whole page down).
        if (!licence) {
          let text = manifestText
          if (!text) {
            try {
              const ctl = new AbortController(); const tm = setTimeout(() => ctl.abort(), 15000)
              const r = await fetch(viaApp(url, 'manifest'), { headers: px ? {} : extraHdrs, signal: ctl.signal }); clearTimeout(tm)
              text = (await r.text()).slice(0, 2_000_000)
            } catch { text = '' }
          }
          if (cancelled) return
          if (text) { const L = parseLadder(text, kind); if (L.video.length || L.audio.length) setLadder(L) }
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
        const RT = shaka.net.NetworkingEngine.RequestType
        player.getNetworkingEngine().registerRequestFilter((type, req) => {
          const isLicence = type === RT.LICENSE
          if (px) {
            // the app adds the request's headers itself
            const k = type === RT.MANIFEST ? 'manifest' : type === RT.SEGMENT ? 'segment' : isLicence ? 'licence' : 'other'
            req.uris = req.uris.map(u => viaApp(u, k))
            return
          }
          if (!isLicence || licence) Object.assign(req.headers, extra)
        })
        // relative segment URLs must resolve against the real address
        if (px) player.getNetworkingEngine().registerResponseFilter((type, resp) => {
          const f = resp.headers && resp.headers['x-apm-final-url']
          if (f) resp.uri = f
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
      // no manifest read (e.g. ClearKey path): build the ladder from the player's list
      setLadder(L => {
        if (L && L.video.length) return L
        const vids = new Map(), auds = new Map()
        p.getVariantTracks().forEach(t => {
          if (t.height) vids.set(`${t.width}x${t.height}@${t.videoBandwidth || t.bandwidth}`, { width: t.width || 0, height: t.height, bandwidth: t.videoBandwidth || t.bandwidth || 0, codecs: t.videoCodec || '', frameRate: t.frameRate || 0 })
          if (t.audioCodec || t.language) auds.set(`${t.language}|${t.audioCodec}|${t.audioBandwidth}|${t.channelsCount}`, { bandwidth: t.audioBandwidth || 0, codecs: t.audioCodec || '', lang: t.language || '', label: t.label || '', channels: t.channelsCount ? String(t.channelsCount) : '' })
        })
        return { video: [...vids.values()].sort((a, b) => b.height - a.height || b.bandwidth - a.bandwidth), audio: [...auds.values()].sort((a, b) => b.bandwidth - a.bandwidth), text: 0 }
      })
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
      if (p) {
        const vt = p.getVariantTracks().find(t => t.active)
        const a = vt ? { height: vt.height || 0, bandwidth: vt.videoBandwidth || vt.bandwidth || 0 } : null
        setActive(prev => (prev && a && prev.height === a.height && prev.bandwidth === a.bandwidth) ? prev : a)
      }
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

  // lock the player to one rendition of the ladder (closest bitrate at that height)
  const pickRendition = (r) => {
    const p = playerRef.current
    if (!p) return
    const cands = p.getVariantTracks().filter(t => (t.height || 0) === r.height)
    if (!cands.length) return
    const best = cands.reduce((a, b) => Math.abs((b.videoBandwidth || b.bandwidth) - r.bandwidth) < Math.abs((a.videoBandwidth || a.bandwidth) - r.bandwidth) ? b : a)
    p.configure({ abr: { enabled: false } }); p.selectVariantTrack(best, true)
    setQuality(String(tracks.find(t => t.height === r.height)?.id ?? 'auto'))
  }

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
      {/* controls on top, so they're always in view */}
      <Flex mb={2} align="center" gap={3} wrap="wrap" fontSize="11px" color="#64748b">
        {ladder && ladder.video.length > 0 && (
          <Button size="xs" h="22px" variant="outline" borderColor={showLadder ? C.pu : C.border} color={showLadder ? C.pu : '#475569'} bg={showLadder ? 'rgba(124,106,247,0.08)' : '#fff'}
            fontWeight={600} onClick={() => setShowLadder(v => !v)} aria-expanded={showLadder} title="All renditions in this stream">
            📶 Ladder · {ladder.video.length} video{ladder.audio.length ? ` · ${ladder.audio.length} audio` : ''} · max {ladder.video[0].width}×{ladder.video[0].height} {showLadder ? '▴' : '▾'}
          </Button>
        )}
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
      {showLadder && ladder && (
        <Box mb={2} bg="#fff" border={`1px solid ${C.border}`} borderRadius="6px" overflow="hidden">
          <Flex px={3} py={1.5} gap={4} wrap="wrap" bg="#fafafe" borderBottom={`1px solid ${C.border}`} fontSize="11px" color="#475569">
            <Text><b>Max</b> {ladder.video[0].width}×{ladder.video[0].height} · {fmtBits(ladder.video[0].bandwidth)}</Text>
            <Text><b>Min</b> {ladder.video[ladder.video.length - 1].width}×{ladder.video[ladder.video.length - 1].height} · {fmtBits(ladder.video[ladder.video.length - 1].bandwidth)}</Text>
            <Text>{ladder.video.length} video · {ladder.audio.length} audio{ladder.text ? ` · ${ladder.text} subtitle` : ''}</Text>
            {playerRef.current && <Text color="#94a3b8">Click a row to lock to it · Quality → Auto to undo</Text>}
          </Flex>
          <Box as="table" w="100%" fontSize="11.5px" fontFamily={C.mono} style={{ borderCollapse: 'collapse' }}>
            <Box as="thead" color="#94a3b8" fontSize="10px" textAlign="left">
              <Box as="tr">{['#', 'Resolution', 'Bitrate', 'FPS', 'Codec', ''].map(h => <Box as="th" key={h} px={3} py={1} fontWeight={700} borderBottom={`1px solid ${C.border}`}>{h}</Box>)}</Box>
            </Box>
            <Box as="tbody">
              {ladder.video.map((r, i) => {
                const on = active && active.height === r.height && Math.abs(active.bandwidth - r.bandwidth) <= Math.max(2000, r.bandwidth * 0.02)
                return (
                  <Box as="tr" key={i} onClick={() => pickRendition(r)} cursor={playerRef.current ? 'pointer' : 'default'}
                    bg={on ? 'rgba(45,212,191,0.12)' : i === 0 ? 'rgba(124,106,247,0.05)' : 'transparent'} _hover={playerRef.current ? { bg: '#f4f4fb' } : undefined}>
                    <Box as="td" px={3} py={1} color="#94a3b8">{i + 1}</Box>
                    <Box as="td" px={3} py={1} fontWeight={i === 0 ? 700 : 500} color="#1a1a2e">{r.width}×{r.height}{i === 0 ? '  max' : ''}</Box>
                    <Box as="td" px={3} py={1}>{fmtBits(r.bandwidth)}</Box>
                    <Box as="td" px={3} py={1}>{r.frameRate || '—'}</Box>
                    <Box as="td" px={3} py={1} title={r.codecs}>{codecName(r.codecs) || r.codecs || '—'} <Text as="span" color="#94a3b8">{r.codecs}</Text></Box>
                    <Box as="td" px={3} py={1} color="#0f766e" fontWeight={700}>{on ? '▶ playing' : ''}</Box>
                  </Box>
                )
              })}
            </Box>
          </Box>
          {ladder.audio.length > 0 && (
            <Flex px={3} py={2} gap={1.5} wrap="wrap" borderTop={`1px solid ${C.border}`} align="center">
              <Text fontSize="10px" fontWeight={700} color="#94a3b8" mr={1}>AUDIO</Text>
              {ladder.audio.map((a, i) => (
                <Text key={i} as="span" fontSize="10.5px" fontFamily={C.mono} bg="#f4f4fb" border={`1px solid ${C.border}`} borderRadius="4px" px={1.5} py="1px" color="#334155"
                  title={a.codecs}>
                  {[a.lang || a.label, codecName(a.codecs), channelsName(a.channels), a.bandwidth ? fmtBits(a.bandwidth) : ''].filter(Boolean).join(' · ')}
                </Text>
              ))}
            </Flex>
          )}
        </Box>
      )}
      {(drmInfo || showDrm) && streaming && !(licence && !drmInfo) && (
        <Box mb={2} px={3} py={2.5} bg="#fffbeb" border="1px solid rgba(217,119,6,0.35)" borderRadius="6px">
          <Flex align="center" gap={2} wrap="wrap">
            <Text fontSize="12px" color="#92400e" fontWeight={700}>🔐 {drmInfo ? `This stream is DRM-protected (${drmInfo})` : 'DRM settings'}</Text>
            {drmInfo && <Text fontSize="11px" color="#92400e">— plays in a browser player window; its traffic still goes through API Market.</Text>}
          </Flex>
          <Flex mt={2} gap={2} align="center" wrap="wrap">
            <Select size="xs" h="28px" w="170px" value={drmKs} bg="#fff" borderRadius="5px" fontSize="12px"
              onChange={e => setDrmField('keySystem', e.target.value)} aria-label="DRM system">
              {DRM_CHOICES.map(c => {
                const off = (c.id === 'fairplay' && !isMac) || (c.id === 'playready' && browsers && browsers.platform !== 'win32')
                return <option key={c.id} value={c.id} disabled={off}>{c.label}{off ? (c.id === 'fairplay' ? ' — Mac only' : ' — Windows only') : ''}</option>
              })}
            </Select>
            <Input size="xs" h="28px" flex="1 1 320px" value={drm.licenceUrl} onChange={e => setDrmField('licenceUrl', e.target.value)}
              placeholder="Licence server URL" fontFamily={C.mono} fontSize="11.5px" bg="#fff" borderRadius="5px"
              onKeyDown={e => { e.stopPropagation(); if (e.key === 'Enter') openDrmWindow() }} aria-label="Licence server URL" />
          </Flex>
          {(drm.licenceUrl && drm.licenceUrl === autoRef.current.lic) || licOptions.length > 1 ? (
            <Flex mt={1} gap={2} align="center" wrap="wrap" fontSize="10.5px" color="#a16207">
              {drm.licenceUrl && drm.licenceUrl === autoRef.current.lic && <Text>↳ Taken from the response{autoRef.current.licPath ? `: ${autoRef.current.licPath}` : ''}</Text>}
              {licOptions.length > 1 && (
                <Select size="xs" h="22px" w="auto" maxW="360px" fontSize="10.5px" bg="#fff" borderRadius="4px" value=""
                  onChange={e => { const h = licOptions[+e.target.value]; if (h) { autoRef.current.lic = h.url; autoRef.current.licPath = h.path; setDrmField('licenceUrl', h.url) } }}
                  aria-label="Other licence URLs in the response">
                  <option value="">{licOptions.length} licence URLs in the response — pick…</option>
                  {licOptions.map((h, i) => <option key={h.url} value={i}>{(h.ks ? h.ks + ' · ' : '') + (h.path || h.url)}</option>)}
                </Select>
              )}
            </Flex>
          ) : null}
          {drmKs === 'fairplay' && (
            <Input mt={2} size="xs" h="28px" value={drm.certUrl} onChange={e => setDrmField('certUrl', e.target.value)}
              placeholder="FairPlay certificate URL" fontFamily={C.mono} fontSize="11.5px" bg="#fff" borderRadius="5px"
              onKeyDown={e => e.stopPropagation()} aria-label="FairPlay certificate URL" />
          )}
          {drmKs !== 'clearkey' && (
            <Checkbox mt={2} size="sm" isChecked={!!drm.licenceUseApiHeaders} onChange={e => setDrmField('licenceUseApiHeaders', e.target.checked)}>
              <Text fontSize="11px" color="#92400e">Also send this request's headers (e.g. Authorization) to the licence server</Text>
            </Checkbox>
          )}
          {drmKs !== 'clearkey' && (
            <Textarea mt={2} size="xs" rows={2} value={drm.licenceHeaders} onChange={e => setDrmField('licenceHeaders', e.target.value)}
              placeholder={'Licence request headers, one per line — {{variables}} work\nAuthorization: Bearer {{edgeToken}}'}
              fontFamily={C.mono} fontSize="11.5px" bg="#fff" borderRadius="5px" resize="vertical"
              onKeyDown={e => e.stopPropagation()} aria-label="Licence request headers" />
          )}
          <Flex mt={2} gap={2} align="center" wrap="wrap">
            {drmKs === 'clearkey' ? (
              <Button size="xs" h="28px" bg={C.pu} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }} isDisabled={!drm.licenceUrl.trim()}
                onClick={openDrmWindow}>▶ Play here with ClearKey</Button>
            ) : hasDrmWindow ? (
              <Button size="xs" h="28px" bg={C.pu} color="#fff" fontWeight={700} _hover={{ opacity: 0.9 }}
                isDisabled={!browserFor(drmKs)} onClick={openDrmWindow}
                title={browserFor(drmKs) ? `Opens a player window in ${browserFor(drmKs)}` : 'No browser with this DRM was found'}>
                ▶ Open DRM player{browserFor(drmKs) ? ` in ${browserFor(drmKs)}` : ''}
              </Button>
            ) : (
              <Text fontSize="11px" color="#92400e">The DRM player window is available in the desktop app.</Text>
            )}
            {hasDrmWindow && drmKs !== 'clearkey' && browsers && !browserFor(drmKs) && (
              <Text fontSize="11px" color={C.red}>
                {drmKs === 'fairplay' ? 'FairPlay plays only in Safari on a Mac.' : drmKs === 'playready' ? 'PlayReady needs Microsoft Edge on Windows.' : 'Install Microsoft Edge or Google Chrome for Widevine.'}
              </Text>
            )}
            {drmKs !== 'clearkey' && <Text fontSize="10.5px" color="#a16207">Uses this request's headers too{sendHeaders ? '' : ' (off — "Send request headers" is unticked)'}.</Text>}
          </Flex>
          {drmOpenMsg && (
            <Text mt={1.5} fontSize="11.5px" color={drmOpenMsg.ok ? C.green : C.red}>{drmOpenMsg.ok ? '✓ ' : '✗ '}{drmOpenMsg.text}</Text>
          )}
        </Box>
      )}
      {error && (
        <Box mb={2} px={3} py={2} bg="#fef2f2" border="1px solid rgba(220,38,38,0.25)" borderRadius="6px">
          <Text fontSize="12px" color={C.red} fontWeight={600}>✗ {error}</Text>
          <Flex mt={1.5} gap={2} wrap="wrap">
            <Button size="xs" variant="outline" borderColor="rgba(220,38,38,0.3)" color={C.red} onClick={() => setReloadKey(k => k + 1)}>↻ Try again</Button>
            {streaming && !showDrm && (
              <Button size="xs" variant="outline" borderColor="rgba(217,119,6,0.4)" color="#92400e" onClick={() => setShowDrm(true)}>🔐 DRM / browser player</Button>
            )}
          </Flex>
        </Box>
      )}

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

    </Box>
  )
}
