// ── Media detection for the ▶ play view ────────────────────────────────────
// mediaKind(url, contentType, body) → 'hls' | 'dash' | 'video' | 'audio' | null
// findMediaUrls(body, parsedJson)   → [{ url, kind, path }]  (links inside an API response)

const EXT = [
  [/\.m3u8(\?|#|$)/i, 'hls'],
  [/\.mpd(\?|#|$)/i, 'dash'],
  [/\/manifest(\(format=m3u8[^)]*\))(\?|#|$)/i, 'hls'],     // Azure / Smooth-origin style
  [/\/manifest(\(format=mpd[^)]*\))(\?|#|$)/i, 'dash'],
  [/\.(mp4|m4v|webm|mov|mkv|ogv)(\?|#|$)/i, 'video'],
  [/\.(mp3|m4a|aac|ogg|oga|wav|flac|opus)(\?|#|$)/i, 'audio'],
]

export function kindFromUrl(url) {
  const u = String(url || '')
  for (const [re, kind] of EXT) if (re.test(u)) return kind
  return null
}

export function kindFromContentType(ct) {
  const t = String(ct || '').toLowerCase()
  if (/mpegurl|vnd\.apple\.mpegurl/.test(t)) return 'hls'
  if (/dash\+xml/.test(t)) return 'dash'
  if (/^video\//.test(t)) return 'video'
  if (/^audio\//.test(t) && !/mpegurl/.test(t)) return 'audio'
  return null
}

// What the response ITSELF is (a manifest or a media file), if anything
export function mediaKind(url, contentType, body) {
  const head = String(body || '').slice(0, 400).trimStart()
  if (head.startsWith('#EXTM3U')) return 'hls'
  if (/^(<\?xml[^>]*>\s*)?<MPD[\s>]/i.test(head)) return 'dash'
  return kindFromContentType(contentType) || kindFromUrl(url)
}

const URL_RE = /https?:\/\/[^\s"'<>\\]+/g

// Media links inside a response (JSON values, or plain text / XML)
export function findMediaUrls(body, parsedJson, cap = 200) {
  const out = []
  const seen = new Set()
  const add = (url, path) => {
    const clean = String(url).replace(/[),.;]+$/, '')
    const kind = kindFromUrl(clean)
    if (!kind || seen.has(clean) || out.length >= cap) return
    seen.add(clean)
    out.push({ url: clean, kind, path })
  }
  if (parsedJson && typeof parsedJson === 'object') {
    // walk the JSON so each link carries the field it came from
    let leaves = 0
    const walk = (v, path) => {
      if (out.length >= cap || leaves > 200000) return
      if (typeof v === 'string') {
        leaves++
        if (v.length < 4000 && /^https?:\/\//i.test(v)) add(v, path)
        else if (v.length < 20000 && /https?:\/\//i.test(v)) (v.match(URL_RE) || []).forEach(u => add(u, path))
      } else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`))
      else if (v && typeof v === 'object') Object.keys(v).forEach(k => walk(v[k], path ? `${path}.${k}` : k))
    }
    walk(parsedJson, '')
    return out
  }
  const text = String(body || '').slice(0, 2_000_000)
  ;(text.match(URL_RE) || []).forEach(u => add(u, ''))
  return out
}

export const KIND_LABEL = { hls: 'HLS', dash: 'DASH', video: 'Video', audio: 'Audio' }

// Is this manifest DRM-protected? → 'Widevine' | 'PlayReady' | 'FairPlay' |
// 'ClearKey' | 'Widevine/PlayReady (CENC)' | null. AES-128 HLS is NOT DRM
// (the player decrypts it itself).
export function detectDrm(manifest, kind) {
  const t = String(manifest || '')
  if (!t) return null
  if (kind === 'dash' || /<MPD[\s>]/i.test(t)) {
    // also namespaced (<mpd:ContentProtection>) and CENC attributes/boxes
    if (!/<([\w-]+:)?ContentProtection\b|cenc:default_KID|cenc:pssh|mspr:pro/i.test(t)) return null
    const sys = []
    if (/edef8ba9-79d6-4ace-a3c8-27dcd51d21ed/i.test(t)) sys.push('Widevine')
    if (/9a04f079-9840-4286-ab92-e65be0885f95/i.test(t)) sys.push('PlayReady')
    if (/94ce86fb-07ff-4f43-adb8-93d2fa968ca2/i.test(t)) sys.push('FairPlay')
    if (/e2719d58-a985-b3c9-781a-b030af78d30e|1077efec-c0b2-4d02-ace3-3c1e52e2fb4b/i.test(t)) sys.push('ClearKey')
    return sys.length ? sys.join(' / ') : 'Widevine/PlayReady (CENC)'
  }
  const keys = t.match(/#EXT-X-(SESSION-)?KEY:[^\n]*/gi) || []
  for (const k of keys) {
    if (/METHOD=NONE/i.test(k) || /METHOD=AES-128/i.test(k)) continue
    if (/com\.widevine|edef8ba9/i.test(k)) return 'Widevine'
    if (/com\.microsoft\.playready|9a04f079/i.test(k)) return 'PlayReady'
    if (/com\.apple\.streamingkeydelivery/i.test(k)) return 'FairPlay'
    if (/SAMPLE-AES/i.test(k)) return 'SAMPLE-AES DRM'
  }
  return null
}

// ── DRM safety (shared by the player and the app's startup check) ────────
export const KEY_SYSTEMS = {
  widevine:  { id: 'com.widevine.alpha',      label: 'Widevine' },
  playready: { id: 'com.microsoft.playready', label: 'PlayReady' },
  clearkey:  { id: 'org.w3.clearkey',         label: 'ClearKey' },
}
export const guessKeySystem = (licenceUrl) => {
  const u = String(licenceUrl || '').toLowerCase()
  if (/playready|rightsmanager|\bprls\b|\/pr\b/.test(u)) return 'playready'
  if (/clearkey|clear-key/.test(u)) return 'clearkey'
  return 'widevine'
}
export const DRM_ATTEMPT_KEY = 'apm_drm_attempt'   // set while a DRM start is in progress
export const DRM_BLOCKED_KEY = 'apm_drm_blocked'   // { widevine: 'reason', … } after a crash
export const readJson = (k) => { try { return JSON.parse(localStorage.getItem(k) || 'null') } catch { return null } }
export const writeJson = (k, v) => { try { if (v == null) localStorage.removeItem(k); else localStorage.setItem(k, JSON.stringify(v)) } catch { /* ignore */ } }
// Called once at startup (App): if the previous session died in the middle
// of a DRM start, block that key system and return a message to show.
export function checkPreviousDrmCrash() {
  const a = readJson(DRM_ATTEMPT_KEY)
  if (!a) return null
  writeJson(DRM_ATTEMPT_KEY, null)
  const blocked = readJson(DRM_BLOCKED_KEY) || {}
  blocked[a.ks] = new Date().toISOString()
  writeJson(DRM_BLOCKED_KEY, blocked)
  return `The app restarted because starting ${KEY_SYSTEMS[a.ks]?.label || a.ks} DRM crashed it. This desktop build can't decrypt ${KEY_SYSTEMS[a.ks]?.label || 'that'} streams, so it won't be tried automatically again.`
}

