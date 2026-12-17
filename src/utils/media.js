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

// ── Bitrate ladder from a manifest (DASH .mpd or HLS master .m3u8) ──
// → { video: [{ width, height, bandwidth, codecs, frameRate }], audio: [{ bandwidth, codecs, lang, label, channels }], text: n }
// Video sorted best first. Works without playing (so also for DRM streams).
const attr = (tag, name) => { const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i')); return m ? m[1] : '' }
const fpsOf = (v) => { if (!v) return 0; const [a, b] = String(v).split('/').map(Number); return b ? +(a / b).toFixed(3) : +a || 0 }
export function parseLadder(text, kind) {
  const out = { video: [], audio: [], text: 0 }
  const t = String(text || '')
  if (!t) return out
  if (kind === 'dash' || /<MPD[\s>]/i.test(t)) {
    // each AdaptationSet: its own attributes are inherited by its Representations
    const sets = t.match(/<AdaptationSet\b[\s\S]*?<\/AdaptationSet>/gi) || []
    for (const set of sets) {
      const head = set.match(/<AdaptationSet\b[^>]*>/i)[0]
      const sType = (attr(head, 'contentType') || attr(head, 'mimeType')).toLowerCase()
      const reps = set.match(/<Representation\b[^>]*>/gi) || []
      for (const r of reps) {
        const mime = (attr(r, 'mimeType') || attr(head, 'mimeType')).toLowerCase()
        const type = mime.startsWith('video') || /video/.test(sType) ? 'video' : mime.startsWith('audio') || /audio/.test(sType) ? 'audio'
          : /text|application\/(ttml|mp4)/.test(mime) || /text/.test(sType) ? 'text' : (attr(r, 'width') ? 'video' : 'other')
        const codecs = attr(r, 'codecs') || attr(head, 'codecs')
        const bandwidth = +attr(r, 'bandwidth') || 0
        if (type === 'video') out.video.push({ width: +(attr(r, 'width') || attr(head, 'width')) || 0, height: +(attr(r, 'height') || attr(head, 'height')) || 0, bandwidth, codecs, frameRate: fpsOf(attr(r, 'frameRate') || attr(head, 'frameRate')) })
        else if (type === 'audio') {
          const ch = (set.match(/<AudioChannelConfiguration\b[^>]*value="([^"]*)"/i) || [])[1] || ''
          out.audio.push({ bandwidth, codecs, lang: attr(head, 'lang') || attr(r, 'lang'), label: attr(head, 'label') || attr(head, 'id'), channels: ch })
        } else if (type === 'text') out.text++
      }
    }
  } else if (kind === 'hls' || /#EXTM3U/.test(t)) {
    const lines = t.split(/\r?\n/)
    const hlsAttr = (line, name) => { const m = line.match(new RegExp(`(?:^|[:,])${name}=("([^"]*)"|[^,]*)`, 'i')); return m ? (m[2] ?? m[1]) : '' }
    for (const line of lines) {
      if (line.startsWith('#EXT-X-STREAM-INF')) {
        const [w, h] = (hlsAttr(line, 'RESOLUTION') || 'x').split('x').map(Number)
        out.video.push({ width: w || 0, height: h || 0, bandwidth: +hlsAttr(line, 'BANDWIDTH') || 0, codecs: hlsAttr(line, 'CODECS'), frameRate: +hlsAttr(line, 'FRAME-RATE') || 0, avg: +hlsAttr(line, 'AVERAGE-BANDWIDTH') || 0 })
      } else if (line.startsWith('#EXT-X-MEDIA')) {
        const type = hlsAttr(line, 'TYPE').toUpperCase()
        if (type === 'AUDIO') out.audio.push({ bandwidth: 0, codecs: '', lang: hlsAttr(line, 'LANGUAGE'), label: hlsAttr(line, 'NAME'), channels: hlsAttr(line, 'CHANNELS') })
        else if (type === 'SUBTITLES' || type === 'CLOSED-CAPTIONS') out.text++
      }
    }
    // HLS repeats a rendition once per audio group: keep one of each
    const seen = new Set()
    out.video = out.video.filter(v => { const k = `${v.width}x${v.height}@${v.bandwidth}|${v.codecs}`; if (seen.has(k)) return false; seen.add(k); return true })
  }
  out.video.sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth))
  out.audio.sort((a, b) => b.bandwidth - a.bandwidth)
  return out
}
// channels: "2" -> "2.0", "6" -> "5.1", Dolby "F801" -> "5.1", "FA01" -> "7.1"
export function channelsName(c) {
  const s = String(c || '').toUpperCase()
  const map = { '1': '1.0', '2': '2.0', '6': '5.1', '8': '7.1', 'A000': '2.0', 'F801': '5.1', 'FA01': '7.1', 'F800': '5.0' }
  return map[s] || (s ? s + 'ch' : '')
}
// "avc1.640028" -> "H.264", "hvc1.2…" -> "HEVC", "dvh1…" -> "Dolby Vision" …
export function codecName(c) {
  const s = String(c || '').toLowerCase()
  const names = []
  if (/avc1|avc3/.test(s)) names.push('H.264')
  if (/hvc1|hev1/.test(s)) names.push('HEVC')
  if (/dvh1|dvhe|dva1|dvav/.test(s)) names.push('Dolby Vision')
  if (/av01/.test(s)) names.push('AV1')
  if (/vp09|vp9/.test(s)) names.push('VP9')
  if (/mp4a\.40\.2\b/.test(s)) names.push('AAC-LC')
  else if (/mp4a\.40\.(5|29)\b/.test(s)) names.push('HE-AAC')
  else if (/mp4a/.test(s)) names.push('AAC')
  if (/ec-3|eac3/.test(s)) names.push('E-AC-3')
  if (/ac-3|\bac3/.test(s)) names.push('AC-3')
  if (/ac-4/.test(s)) names.push('AC-4')
  if (/opus/.test(s)) names.push('Opus')
  return names.join(' + ')
}

// ── Licence-server URLs inside an API response (playback / authorize APIs
// return them next to the manifest URL). → [{ url, path, ks, isCert }]
// ks: 'widevine' | 'playready' | 'fairplay' | 'clearkey' | null (unknown)
const LIC_KEY = /licen[cs]e|^la_?url$|laurl|lic_?url|drm.*(url|server|uri)|(url|server|uri).*drm|widevine|playready|fairplay|clearkey|key_?server|keyserver|certificate|cert_?url|^cert$|fps.*cert|server_?cert/i
const LIC_URL = /licen[cs]e|rightsmanager|getlicen|\/widevine|\/playready|\/fairplay|\/fps\b|\/drm\b|\/drm\/|proxy\/(wv|pr|fp)|\/wv\/|\/pr\/|\/fp\/|drmtoday|ezdrm|axprod|keyos|buydrm|vualto|castlabs|expressplay|irdeto|\/certificate|\/cert\b|fairplay\.cer|\.cer\b|\.der\b/i
const guessKs = (t) => /fairplay|\bfps\b|\/fp\/|fps_|_fps|skd|\.cer\b|\.der\b/i.test(t) ? 'fairplay'
  : /playready|rightsmanager|\bpr\b|\/pr\/|_pr\b|pr_/i.test(t) ? 'playready'
  : /widevine|\bwv\b|\/wv\/|_wv\b|wv_/i.test(t) ? 'widevine'
  : /clear-?key/i.test(t) ? 'clearkey' : null
export function findLicenceUrls(body, parsedJson, cap = 30) {
  const out = [], seen = new Set()
  const add = (url, path, key) => {
    const clean = String(url).trim().replace(/[),.;]+$/, '')
    if (!/^https?:\/\//i.test(clean) || seen.has(clean) || out.length >= cap) return
    const keyHit = LIC_KEY.test(key || ''), urlHit = LIC_URL.test(clean)
    if (!keyHit && !urlHit) return
    if (kindFromUrl(clean)) return                       // a manifest / media file, not a licence server
    if (/\b(terms|help|faq|polic(y|ies)|privacy|about|legal|agreement|eula|support)\b|\.html?($|\?)/i.test(clean)) return   // web pages
    seen.add(clean)
    const t = `${path} ${clean}`
    out.push({ url: clean, path, ks: guessKs(t), isCert: /certificate|cert(_|-)?url|\bcert\b|\.cer\b|\.der\b/i.test(t) })
  }
  if (parsedJson && typeof parsedJson === 'object') {
    let leaves = 0
    const walk = (v, path, key) => {
      if (out.length >= cap || leaves > 200000) return
      if (typeof v === 'string') { leaves++; if (v.length < 4000 && /^https?:\/\//i.test(v.trim())) add(v, path, key) }
      else if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${path}[${i}]`, key))
      else if (v && typeof v === 'object') Object.keys(v).forEach(k => walk(v[k], path ? `${path}.${k}` : k, k))
    }
    walk(parsedJson, '', '')
    return out
  }
  const text = String(body || '').slice(0, 2_000_000)
  ;(text.match(URL_RE) || []).forEach(u => add(u, '', ''))
  return out
}
// which found URL best fits this stream: matching DRM system first, then
// the one sitting closest to the stream's own field in the JSON
export function pickLicence(hints, ks, streamPath, wantCert = false) {
  const common = (a, b) => { const x = String(a || '').split(/[.[\]]+/), y = String(b || '').split(/[.[\]]+/); let n = 0; while (n < x.length && n < y.length && x[n] === y[n]) n++; return n }
  const list = (hints || []).filter(h => !!h.isCert === wantCert && (!h.ks || h.ks === ks))
  list.sort((a, b) => (Number(b.ks === ks) - Number(a.ks === ks)) || (common(b.path, streamPath) - common(a.path, streamPath)))
  return list[0] || null
}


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

