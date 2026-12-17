// ── DRM player window ─────────────────────────────────────────────────────
// Plain Electron has no Widevine / PlayReady / FairPlay decryption module, so
// DRM streams are played in a real browser that has one: Edge (Widevine +
// PlayReady) or Chrome (Widevine) in "app mode" (no tabs / address bar), or
// Safari on a Mac (FairPlay). Clear streams keep playing inside the app.
//
// The browser only DECRYPTS. Every request the player makes -- manifest,
// segments, licence, FairPlay certificate -- goes to a small server here on
// 127.0.0.1, and API Market sends it on with its own network stack and the
// request's headers. So traffic leaves from the app (same IP / proxy / tokens)
// and each request shows up in the app's Network log.
//
// Safety: the server listens on 127.0.0.1 only, every URL carries a random
// per-session token, and requests must come to our own host:port (blocks
// DNS-rebinding pages). Sessions expire after 12 hours.
const http = require('http')
const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { spawn } = require('child_process')

let server = null, port = 0, getWin = () => null, undici = null
const sessions = new Map()          // token -> config
const SESSION_TTL = 12 * 3600 * 1000

// headers the browser adds that must not be forwarded to the CDN / licence server
const DROP_REQ = /^(host|origin|referer|cookie|connection|keep-alive|accept-encoding|content-length|transfer-encoding|upgrade|te|trailer|proxy-.*|sec-.*|user-agent|pragma|cache-control|dnt|priority)$/i
// response headers that don't apply after we've decoded / re-streamed the body
const DROP_RESP = /^(content-encoding|content-length|transfer-encoding|connection|keep-alive|set-cookie|access-control-.*|strict-transport-security|content-security-policy.*|alt-svc)$/i

function init(opts) {
  getWin = opts.getWindow || getWin
  undici = opts.undici || null
}

function log(entry) {
  const w = getWin()
  if (w && !w.isDestroyed()) w.webContents.send('network-log-entry', { source: 'player', timestamp: Date.now(), ...entry })
}

function shakaFile() {
  try { return require.resolve('shaka-player/dist/shaka-player.compiled.js') } catch { return null }
}

function ensureServer() {
  if (server) return Promise.resolve(port)
  return new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => handle(req, res).catch(err => {
      try { res.writeHead(502, { 'content-type': 'text/plain' }); res.end(String(err?.message || err)) } catch { /* closed */ }
    }))
    s.on('error', reject)
    s.listen(0, '127.0.0.1', () => { server = s; port = s.address().port; resolve(port) })
  })
}

async function handle(req, res) {
  // only our own origin (stops DNS-rebinding tricks from other web pages)
  const host = String(req.headers.host || '')
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) { res.writeHead(403); res.end(); return }
  // the in-app player (apm-player:// page) calls us cross-origin
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'access-control-allow-origin': '*', 'access-control-allow-private-network': 'true', 'access-control-allow-methods': 'GET, POST, HEAD, OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] || '*', 'access-control-max-age': '600' })
    res.end(); return
  }
  const u = new URL(req.url, `http://${host}`)
  const parts = u.pathname.split('/').filter(Boolean)   // ['play', token] | ['x', token] | ['shaka.js']

  if (parts[0] === 'shaka.js') {
    const f = shakaFile()
    if (!f) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'max-age=3600' })
    fs.createReadStream(f).pipe(res)
    return
  }
  const cfg = sessions.get(parts[1])
  if (!cfg || Date.now() - cfg.createdAt > SESSION_TTL) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('This player link has expired — open it again from API Market.'); return }

  if (parts[0] === 'play') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(playerPage(parts[1], cfg))
    return
  }
  if (parts[0] === 'x') return forward(req, res, cfg, u)
  res.writeHead(404); res.end()
}

// Headers for an outgoing request. Manifest / segments get the API request's
// own headers (CDN tokens…). Licence / certificate calls get ONLY the licence
// headers (+ Origin / Referer): sending the API's sign-in token there made
// licence servers answer "401 Jwt issuer is not configured".
function buildHeaders(incoming, cfg, kind) {
  const headers = {}
  for (const [k, v] of incoming) if (!DROP_REQ.test(k) && v != null) headers[k] = Array.isArray(v) ? v.join(', ') : String(v)
  if (kind === 'licence' || kind === 'cert') {
    if (cfg.licenceUseApiHeaders) Object.assign(headers, cfg.headers || {})   // opt-in: some licence servers want them
    Object.assign(headers, cfg.licenceHeaders || {})
  } else Object.assign(headers, cfg.headers || {})
  return headers
}

// Same forwarding for the in-app player, served on its own origin
// (apm-player://app/__px/x/<token>?u=…&k=…): no CORS, no local-network block.
async function forwardRequest(request) {
  const u = new URL(request.url)
  const parts = u.pathname.split('/').filter(Boolean)          // ['__px', 'x', token]
  const cfg = sessions.get(parts[2])
  const target = u.searchParams.get('u'), kind = u.searchParams.get('k') || 'other'
  if (parts[1] !== 'x' || !cfg || Date.now() - cfg.createdAt > SESSION_TTL) return new Response('expired', { status: 404 })
  if (!/^https?:\/\//i.test(target || '')) return new Response('bad url', { status: 400 })
  const headers = buildHeaders([...request.headers.entries()], cfg, kind)
  const body = request.method === 'GET' || request.method === 'HEAD' ? undefined : Buffer.from(await request.arrayBuffer())
  const t0 = Date.now()
  let resp
  try {
    resp = await (undici ? undici.fetch : fetch)(target, { method: request.method, headers, body, redirect: 'follow' })
  } catch (err) {
    const msg = err?.cause?.message || err?.message || String(err)
    log({ kind, method: request.method, url: target, status: 0, statusText: 'Error', durationMs: Date.now() - t0, size: 0, requestHeaders: headers, responseHeaders: {}, error: msg })
    return new Response(msg, { status: 502, headers: { 'content-type': 'text/plain' } })
  }
  const out = new Headers({ 'x-apm-final-url': resp.url || target, 'cache-control': 'no-store' })
  const respHeaders = {}
  resp.headers.forEach((v, k) => { respHeaders[k] = v; if (!DROP_RESP.test(k)) out.set(k, v) })
  const base = { kind, method: request.method, url: target, status: resp.status, statusText: resp.statusText, requestHeaders: headers, responseHeaders: respHeaders, error: null }
  if (resp.status >= 400 && kind !== 'segment') {
    const text = await resp.text().catch(() => '')
    log({ ...base, durationMs: Date.now() - t0, size: text.length, ...(text ? { responseBody: text.slice(0, 8192) } : {}) })
    return new Response(text, { status: resp.status, statusText: resp.statusText, headers: out })
  }
  let size = 0
  const counted = resp.body ? resp.body.pipeThrough(new TransformStream({
    transform(chunk, ctl) { size += chunk.length; ctl.enqueue(chunk) },
    flush() { log({ ...base, durationMs: Date.now() - t0, size }) },
  })) : null
  if (!counted) log({ ...base, durationMs: Date.now() - t0, size: 0 })
  return new Response(counted, { status: resp.status, statusText: resp.statusText, headers: out })
}

async function forward(req, res, cfg, u) {
  const target = u.searchParams.get('u')
  const kind = u.searchParams.get('k') || 'other'   // manifest | segment | licence | cert | other
  if (!/^https?:\/\//i.test(target || '')) { res.writeHead(400); res.end('bad url'); return }

  const headers = buildHeaders(Object.entries(req.headers), cfg, kind)
  let body
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    const chunks = []
    for await (const c of req) chunks.push(c)
    body = Buffer.concat(chunks)
  }
  const t0 = Date.now()
  const doFetch = undici ? undici.fetch : fetch
  let resp
  try {
    resp = await doFetch(target, { method: req.method, headers, body, redirect: 'follow' })
  } catch (err) {
    const msg = err?.cause?.message || err?.message || String(err)
    log({ kind, method: req.method, url: target, status: 0, statusText: 'Error', durationMs: Date.now() - t0, size: 0, requestHeaders: headers, responseHeaders: {}, error: msg })
    res.writeHead(502, { 'content-type': 'text/plain', 'x-apm-error': encodeURIComponent(msg), 'access-control-allow-origin': '*' })
    res.end(msg)
    return
  }
  const out = { 'x-apm-final-url': resp.url || target, 'cache-control': 'no-store',
    'access-control-allow-origin': '*', 'access-control-expose-headers': '*' }
  const respHeaders = {}
  resp.headers.forEach((v, k) => { respHeaders[k] = v; if (!DROP_RESP.test(k)) out[k] = v })
  res.writeHead(resp.status, out)
  let size = 0
  // keep the server's answer when a licence / certificate / manifest call
  // fails, so the Network log shows WHY (e.g. "token expired")
  const keep = resp.status >= 400 && kind !== 'segment', kept = []
  try {
    if (resp.body) for await (const chunk of resp.body) {
      size += chunk.length
      if (keep && size <= 8192) kept.push(Buffer.from(chunk))
      if (!res.write(chunk)) await new Promise(r => res.once('drain', r))
    }
  } catch { /* the player closed the connection (seek / stop) */ }
  res.end()
  const responseBody = keep ? Buffer.concat(kept).toString('utf8').slice(0, 8192) : undefined
  log({ kind, method: req.method, url: target, status: resp.status, statusText: resp.statusText, durationMs: Date.now() - t0, size, requestHeaders: headers, responseHeaders: respHeaders, error: null, ...(responseBody ? { responseBody } : {}) })
}

// ── browsers ──
function exists(p) { try { return !!p && fs.existsSync(p) } catch { return false } }
function findBrowsers() {
  const env = process.env, found = {}
  if (process.platform === 'win32') {
    const roots = [env['PROGRAMFILES(X86)'], env.PROGRAMFILES, env.LOCALAPPDATA].filter(Boolean)
    found.edge = roots.map(r => path.join(r, 'Microsoft', 'Edge', 'Application', 'msedge.exe')).find(exists)
    found.chrome = roots.map(r => path.join(r, 'Google', 'Chrome', 'Application', 'chrome.exe')).find(exists)
  } else if (process.platform === 'darwin') {
    const home = require('os').homedir()
    const mac = (app, bin) => [`/Applications/${app}.app/Contents/MacOS/${bin}`, path.join(home, `Applications/${app}.app/Contents/MacOS/${bin}`)].find(exists)
    found.chrome = mac('Google Chrome', 'Google Chrome')
    found.edge = mac('Microsoft Edge', 'Microsoft Edge')
    found.safari = exists('/Applications/Safari.app') ? 'Safari' : null
  } else {
    found.chrome = ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser'].find(exists)
    found.edge = ['/usr/bin/microsoft-edge', '/usr/bin/microsoft-edge-stable'].find(exists)
  }
  return found
}
// which browser can play this DRM, best first
function pickBrowser(keySystem, b) {
  const mac = process.platform === 'darwin'
  if (keySystem === 'fairplay') return mac && b.safari ? { id: 'safari', label: 'Safari' } : null
  if (keySystem === 'playready') return b.edge && process.platform === 'win32' ? { id: 'edge', label: 'Microsoft Edge', path: b.edge } : null
  // widevine (and anything else)
  if (process.platform === 'win32' && b.edge) return { id: 'edge', label: 'Microsoft Edge', path: b.edge }
  if (b.chrome) return { id: 'chrome', label: 'Google Chrome', path: b.chrome }
  if (b.edge) return { id: 'edge', label: 'Microsoft Edge', path: b.edge }
  return null
}
function launch(browser, url) {
  if (browser.id === 'safari') {
    spawn('open', ['-a', 'Safari', url], { detached: true, stdio: 'ignore' }).unref()
    return
  }
  // app mode: its own window, no tabs / address bar; uses the normal browser
  // profile, so the browser's DRM module is already there
  spawn(browser.path, [`--app=${url}`, '--new-window', '--window-size=1120,760'], { detached: true, stdio: 'ignore' }).unref()
}

const NAMES = { widevine: 'Widevine', playready: 'PlayReady', fairplay: 'FairPlay', clearkey: 'ClearKey' }
const KS_ID = { widevine: 'com.widevine.alpha', playready: 'com.microsoft.playready', fairplay: 'com.apple.fps', clearkey: 'org.w3.clearkey' }

// cfg: { url, kind, keySystem, licenceUrl, certUrl, headers, licenceHeaders, title }
async function open(cfg) {
  const keySystem = KS_ID[cfg.keySystem] ? cfg.keySystem : 'widevine'
  if (!/^https?:\/\//i.test(cfg.url || '')) return { ok: false, message: 'The stream URL must start with http:// or https://' }
  const browsers = findBrowsers()
  const browser = pickBrowser(keySystem, browsers)
  if (!browser) {
    const need = keySystem === 'fairplay' ? 'FairPlay plays only in Safari on a Mac.'
      : keySystem === 'playready' ? 'PlayReady needs Microsoft Edge on Windows.'
      : 'Widevine needs Microsoft Edge or Google Chrome — neither was found.'
    return { ok: false, message: need }
  }
  await ensureServer()
  for (const [t, s] of sessions) if (Date.now() - s.createdAt > SESSION_TTL) sessions.delete(t)
  const token = crypto.randomBytes(24).toString('hex')
  sessions.set(token, {
    url: cfg.url, kind: cfg.kind || '', keySystem, title: String(cfg.title || '').slice(0, 200),
    licenceUrl: String(cfg.licenceUrl || '').trim(), certUrl: String(cfg.certUrl || '').trim(),
    headers: cfg.headers || {}, licenceHeaders: cfg.licenceHeaders || {}, licenceUseApiHeaders: !!cfg.licenceUseApiHeaders, createdAt: Date.now(),
  })
  // Safari treats "localhost" as a secure origin for DRM; Chromium accepts 127.0.0.1 too
  const host = browser.id === 'safari' ? 'localhost' : '127.0.0.1'
  const url = `http://${host}:${port}/play/${token}`
  launch(browser, url)
  return { ok: true, browser: browser.label, url }
}

// For the in-app player: a forwarding session without opening a browser.
// Its requests then leave from the app (no CORS, same IP / headers) and are logged.
async function session(cfg) {
  await ensureServer()
  for (const [t, s] of sessions) if (Date.now() - s.createdAt > SESSION_TTL) sessions.delete(t)
  const token = crypto.randomBytes(24).toString('hex')
  sessions.set(token, { url: '', keySystem: 'clearkey', title: '', licenceUrl: '', certUrl: '',
    headers: (cfg && cfg.headers) || {}, licenceHeaders: (cfg && cfg.licenceHeaders) || {}, createdAt: Date.now() })
  return { base: `http://127.0.0.1:${port}`, token }
}

function stop() { try { server?.close() } catch { /* ignore */ } server = null; sessions.clear() }

// ── the player page ──
function esc(s) { return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])) }
function playerPage(token, cfg) {
  const ks = KS_ID[cfg.keySystem]
  const page = {
    token, url: cfg.url, ks, ksName: NAMES[cfg.keySystem], licenceUrl: cfg.licenceUrl, certUrl: cfg.certUrl,
    shakaCdn: 'https://cdn.jsdelivr.net/npm/shaka-player@4/dist/shaka-player.compiled.js',
  }
  const title = cfg.title || cfg.url
  return `<!doctype html><html><head><meta charset="utf-8"><title>API Market Player — ${esc(title)}</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}html,body{margin:0;height:100%;background:#0f1117;color:#e6e8f5;font:13px "Segoe UI",system-ui,-apple-system,sans-serif}
.wrap{display:flex;flex-direction:column;height:100%}
.top{display:flex;align-items:center;gap:10px;padding:10px 14px;background:#161828;border-bottom:1px solid #262940}
.dot{width:22px;height:22px;border-radius:6px;background:radial-gradient(circle at 35% 35%,#8ff0d0,#2fb38a 60%,#1c6f58);flex:0 0 auto}
.t{font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;flex:1;min-width:0}
.pill{font:600 11px ui-monospace,Consolas,monospace;padding:3px 8px;border-radius:10px;background:#23263a;color:#a99ffb;white-space:nowrap}
.pill.ok{color:#2dd4bf}.pill.bad{color:#f87171}
.stage{flex:1;min-height:0;display:flex;align-items:center;justify-content:center;background:#000}
video{width:100%;height:100%;max-height:100%;background:#000}
.bar{display:flex;gap:14px;align-items:center;padding:8px 14px;background:#161828;border-top:1px solid #262940;font:12px ui-monospace,Consolas,monospace;color:#8a8fa8;flex-wrap:wrap}
.bar b{color:#e6e8f5;font-weight:600}
select{background:#23263a;color:#e6e8f5;border:1px solid #33374f;border-radius:5px;padding:3px 6px;font:12px inherit}
.msg{padding:10px 14px;background:#2a1215;color:#fecaca;border-top:1px solid #7f1d1d;display:none;white-space:pre-wrap;font-size:12.5px}
.msg.show{display:block}
.note{margin-left:auto;color:#6b7090;font-family:"Segoe UI",system-ui,sans-serif}
.lbtn{background:#23263a;color:#e6e8f5;border:1px solid #33374f;border-radius:5px;padding:3px 9px;font:600 12px inherit;cursor:pointer}
.lbtn.on{border-color:#a99ffb;color:#a99ffb}
.ladder{display:none;max-height:42vh;overflow:auto;background:#12141f;border-top:1px solid #262940;padding:8px 14px;font:12px ui-monospace,Consolas,monospace}
.ladder.show{display:block}
.ladder table{border-collapse:collapse;width:100%}.ladder th{color:#6b7090;text-align:left;font-size:10.5px;padding:3px 8px;border-bottom:1px solid #262940}
.ladder td{padding:3px 8px;color:#c3c6da;cursor:pointer}.ladder tr:hover td{background:#1b1e2e}.ladder tr.on td{background:rgba(45,212,191,.12);color:#2dd4bf}
.ladder .sum{color:#8a8fa8;margin-bottom:6px}.ladder .au{margin-top:8px;display:flex;flex-wrap:wrap;gap:6px}.ladder .au span{background:#1b1e2e;border:1px solid #2e3250;border-radius:4px;padding:1px 6px;color:#c3c6da}
</style></head><body><div class="wrap">
<div class="top"><div class="dot"></div><div class="t" title="${esc(cfg.url)}">${esc(title)}</div>
<span class="pill" id="ks">${esc(page.ksName)}</span><span class="pill" id="st">Starting…</span></div>
<div class="stage"><video id="v" controls autoplay playsinline></video></div>
<div class="msg" id="msg"></div>
<div class="ladder" id="ladder"></div>
<div class="bar"><button class="lbtn" id="lb" type="button">📶 Ladder</button><span>Quality <select id="q"><option value="auto">Auto</option></select></span>
<span id="stats">—</span><span class="note">Requests go through API Market — see its Network log</span></div>
</div>
<script>window.__APM__=${JSON.stringify(page).replace(/</g, '\\u003c')}</script>
<script src="/shaka.js"></script>
<script>
(async () => {
  const C = window.__APM__, v = document.getElementById('v'), st = document.getElementById('st'), msg = document.getElementById('msg')
  const setSt = (t, cls) => { st.textContent = t; st.className = 'pill' + (cls ? ' ' + cls : '') }
  const fail = (t) => { msg.textContent = t; msg.classList.add('show'); setSt('Error', 'bad') }
  if (!window.shaka) {
    await new Promise(r => { const s = document.createElement('script'); s.src = C.shakaCdn; s.onload = r; s.onerror = r; document.head.append(s) })
    if (!window.shaka) return fail('The player library could not be loaded.')
  }
  shaka.polyfill.installAll()
  if (!shaka.Player.isBrowserSupported()) return fail('This browser cannot play HLS / DASH.')
  // does this browser have the DRM module?
  try {
    const caps = C.ks === 'com.apple.fps'
      ? [{ initDataTypes: ['sinf', 'skd'], videoCapabilities: [{ contentType: 'video/mp4' }] }]
      : [{ initDataTypes: ['cenc'], videoCapabilities: [{ contentType: 'video/mp4; codecs="avc1.42E01E"' }] }]
    await navigator.requestMediaKeySystemAccess(C.ks, caps)
    document.getElementById('ks').className = 'pill ok'; document.getElementById('ks').textContent = C.ksName + ' ✓'
  } catch {
    document.getElementById('ks').className = 'pill bad'; document.getElementById('ks').textContent = C.ksName + ' ✗'
    return fail(C.ksName + ' is not available in this browser.' + (C.ks === 'com.microsoft.playready' ? ' In Edge, check edge://flags for "PlayReady DRM" and that hardware acceleration is on.' : C.ks === 'com.widevine.alpha' ? ' Check that "Widevine Content Decryption Module" is enabled (chrome://components or edge://components) and up to date.' : ''))
  }
  const RT = shaka.net.NetworkingEngine.RequestType
  const kindOf = (t) => t === RT.MANIFEST ? 'manifest' : t === RT.SEGMENT ? 'segment' : t === RT.LICENSE ? 'licence' : (RT.SERVER_CERTIFICATE !== undefined && t === RT.SERVER_CERTIFICATE) ? 'cert' : 'other'
  const via = (u, k) => location.origin + '/x/' + C.token + '?k=' + k + '&u=' + encodeURIComponent(u)
  const player = new shaka.Player()
  await player.attach(v)
  const ne = player.getNetworkingEngine()
  // every request goes through API Market
  ne.registerRequestFilter((type, req) => { req.uris = req.uris.map(u => u.startsWith(location.origin) ? u : via(u, kindOf(type))) })
  // ...but relative URLs must resolve against the real address, not ours
  ne.registerResponseFilter((type, resp) => { const f = resp.headers && (resp.headers['x-apm-final-url'] || resp.headers['X-APM-Final-Url']); if (f) resp.uri = f })
  const drm = { servers: {}, preferredKeySystems: [C.ks] }
  if (C.licenceUrl) drm.servers[C.ks] = C.licenceUrl
  if (C.ks === 'com.apple.fps' && C.certUrl) drm.advanced = { 'com.apple.fps': { serverCertificateUri: C.certUrl } }
  player.configure({ drm, streaming: { bufferingGoal: 30, rebufferingGoal: 2 } })
  const explain = (e) => {
    const c = e && e.code, why = {
      6001: 'This browser could not set up the DRM module for this stream.',
      6007: 'The licence request failed — check the licence URL, its headers / token, and the Network log in API Market.',
      6008: 'The licence server rejected the request (wrong token, expired session, or this device is not allowed).',
      6012: 'No licence URL was given for ' + C.ksName + '.',
      6014: 'The licence server did not send a key for this content.',
      1001: 'A request failed (HTTP error) — see the Network log in API Market for the exact response.',
      1002: 'A request could not reach the server — see the Network log in API Market.',
      4000: 'The manifest could not be read.',
    }[c]
    // the HTTP answer behind a licence / request failure: status + server message
    let http = ''
    try {
      const inner = (e && e.data && e.data[0] && e.data[0].data) ? e.data[0] : e
      const d = inner && inner.data
      if (d && typeof d[1] === 'number') {
        const body = typeof d[2] === 'string' ? d[2] : ''
        const hd = d[3] || {}, why401 = hd['www-authenticate'] || hd['WWW-Authenticate'] || ''
        http = '\\nServer answered HTTP ' + d[1] + (body ? ': ' + body.replace(/\\s+/g, ' ').slice(0, 400) : '') + (why401 ? '\\nReason (WWW-Authenticate): ' + String(why401).slice(0, 300) : '')
      }
    } catch (_) { /* ignore */ }
    return (why || 'Playback error') + (c ? '  (Shaka error ' + c + ')' : '') + http
  }
  player.addEventListener('error', ev => fail(explain(ev.detail)))
  const q = document.getElementById('q')
  const tracks = () => {
    const seen = new Map()
    player.getVariantTracks().forEach(t => { const k = (t.height || 0) + 'p'; if (!seen.has(k) || seen.get(k).bandwidth < t.bandwidth) seen.set(k, t) })
    const list = [...seen.values()].sort((a, b) => (b.height || 0) - (a.height || 0))
    q.innerHTML = '<option value="auto">Auto</option>' + list.map(t => '<option value="' + t.id + '">' + (t.height ? t.height + 'p' : 'audio') + ' · ' + (t.bandwidth / 1e6).toFixed(1) + ' Mbps</option>').join('')
    q.__list = list
  }
  // the bitrate ladder: every rendition, max first; click a row to lock to it
  const lad = document.getElementById('ladder'), lb = document.getElementById('lb')
  const mb = (b) => !b ? '—' : b >= 1e6 ? (b / 1e6).toFixed(2) + ' Mbps' : Math.round(b / 1e3) + ' kbps'
  const codec = (c) => { const s = String(c || '').toLowerCase(); return s.indexOf('dvh') >= 0 || s.indexOf('dva') >= 0 ? 'Dolby Vision' : (s.indexOf('hvc') >= 0 || s.indexOf('hev') >= 0) ? 'HEVC' : s.indexOf('avc') >= 0 ? 'H.264' : s.indexOf('av01') >= 0 ? 'AV1' : s.indexOf('vp09') >= 0 ? 'VP9' : s.indexOf('ec-3') >= 0 ? 'E-AC-3' : s.indexOf('ac-3') >= 0 ? 'AC-3' : s.indexOf('mp4a') >= 0 ? 'AAC' : (c || '') }
  const esc = (t) => String(t).replace(/[&<>"]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]))
  let rows = []
  const drawLadder = () => {
    const vt = player.getVariantTracks(), act = vt.find(t => t.active)
    const vids = new Map(), auds = new Map()
    vt.forEach(t => {
      if (t.height) vids.set(t.width + 'x' + t.height + '@' + (t.videoBandwidth || t.bandwidth), t)
      if (t.audioCodec || t.language) auds.set([t.language, t.audioCodec, t.audioBandwidth, t.channelsCount].join('|'), t)
    })
    rows = [...vids.values()].sort((a, b) => (b.height - a.height) || ((b.videoBandwidth || b.bandwidth) - (a.videoBandwidth || a.bandwidth)))
    if (!rows.length) { lad.innerHTML = '<div class="sum">No video renditions found.</div>'; return }
    const top = rows[0], low = rows[rows.length - 1]
    lad.innerHTML = '<div class="sum">Max ' + top.width + '×' + top.height + ' · ' + mb(top.videoBandwidth || top.bandwidth) + '   ·   Min ' + low.width + '×' + low.height + ' · ' + mb(low.videoBandwidth || low.bandwidth) + '   ·   ' + rows.length + ' video · ' + auds.size + ' audio   ·   click a row to lock to it</div>'
      + '<table><tr><th>#</th><th>Resolution</th><th>Bitrate</th><th>FPS</th><th>Codec</th><th></th></tr>'
      + rows.map((t, i) => { const on = act && act.height === t.height && (act.videoBandwidth || act.bandwidth) === (t.videoBandwidth || t.bandwidth)
          return '<tr data-i="' + i + '"' + (on ? ' class="on"' : '') + '><td>' + (i + 1) + '</td><td>' + t.width + '×' + t.height + (i === 0 ? '  max' : '') + '</td><td>' + mb(t.videoBandwidth || t.bandwidth) + '</td><td>' + (t.frameRate || '—') + '</td><td title="' + esc(t.videoCodec || '') + '">' + esc(codec(t.videoCodec)) + '</td><td>' + (on ? '▶ playing' : '') + '</td></tr>' }).join('')
      + '</table><div class="au">' + [...auds.values()].map(a => '<span>' + esc([a.language, codec(a.audioCodec), a.channelsCount ? a.channelsCount + 'ch' : '', a.audioBandwidth ? mb(a.audioBandwidth) : ''].filter(Boolean).join(' · ')) + '</span>').join('') + '</div>'
  }
  lb.onclick = () => { const show = !lad.classList.contains('show'); lad.classList.toggle('show', show); lb.classList.toggle('on', show); if (show) drawLadder() }
  lad.onclick = (ev) => {
    const tr = ev.target.closest('tr[data-i]'); if (!tr) return
    const r = rows[+tr.getAttribute('data-i')]; if (!r) return
    player.configure({ abr: { enabled: false } }); player.selectVariantTrack(r, true); q.value = 'auto'; setTimeout(drawLadder, 300)
  }
  player.addEventListener('variantchanged', () => { if (lad.classList.contains('show')) drawLadder() })
  player.addEventListener('adaptation', () => { if (lad.classList.contains('show')) drawLadder() })
  q.onchange = () => { if (q.value === 'auto') player.configure({ abr: { enabled: true } }); else { const t = q.__list.find(x => String(x.id) === q.value); if (t) { player.configure({ abr: { enabled: false } }); player.selectVariantTrack(t, true) } } }
  setSt('Loading…')
  try {
    await player.load(C.url)
    tracks(); setSt('Playing', 'ok')
  } catch (e) { fail(explain(e)) }
  setInterval(() => {
    const s = player.getStats(), w = v.videoWidth ? v.videoWidth + '×' + v.videoHeight : '—'
    let ahead = 0; for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) >= v.currentTime) ahead = v.buffered.end(i) - v.currentTime
    document.getElementById('stats').innerHTML = '<b>' + w + '</b> · ' + ((s.streamBandwidth || 0) / 1e6).toFixed(1) + ' Mbps · buffer ' + ahead.toFixed(1) + 's' + (player.isLive() ? ' · LIVE' : '') + (s.droppedFrames ? ' · dropped ' + s.droppedFrames : '')
  }, 1000)
})()
</script></body></html>`
}

module.exports = { init, open, session, forwardRequest, stop, findBrowsers, _test: { ensureServer, sessions, getPort: () => port, playerPage } }
