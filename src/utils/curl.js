// ── cURL import ─────────────────────────────────────────────────────────────
// Parses curl commands copied from any of the usual places:
//
//   • bash / zsh / sh      Chrome/Edge/Firefox "Copy as cURL (bash)", Postman,
//                          Insomnia, API docs, terminal history. Handles '…',
//                          "…", $'…' (ANSI-C, used by Chrome when a body has
//                          newlines, quotes or unicode), adjacent-quote joins
//                          like 'It'\''s', \ line continuations, multi-line
//                          quoted bodies, comments, $VAR → {{VAR}}.
//   • Windows cmd.exe      Chrome/Edge "Copy as cURL (cmd)": ^" ^& ^% ^\^"
//                          escapes, ^ continuations, ^ + blank line = newline
//                          inside a value. Argument quoting follows the real
//                          Windows (MSVCRT) rules, so \" and backslashes in
//                          JSON bodies come through exactly.
//   • PowerShell           curl.exe with ` continuations, '…' / "…" / `"
//                          escapes, and the PS 5.1 \" habit; plus Chrome's
//                          "Copy as PowerShell" (Invoke-WebRequest /
//                          Invoke-RestMethod / iwr / irm with -Headers @{…},
//                          $session.UserAgent, $session.Cookies.Add(…),
//                          $([char]NNN) escapes).
//
// Several commands in one paste/file are all returned (parseCurlAll); shell
// prompts ("$ ", "PS C:\>"), sudo, env assignments, pipes (| jq) and
// redirects (> out.json) are ignored.

const uid = () => Math.random().toString(36).slice(2, 10)

// ── shell detection ────────────────────────────────────────────────────────
const IWR_RE = /(^|[\s;(|=])(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)(?=\s|$)/im
const PS_SESSION_RE = /^\s*\$\w+\s*=\s*New-Object\s+Microsoft\.PowerShell\.Commands\.WebRequestSession/im

export function detectShell(text) {
  if (IWR_RE.test(text) || PS_SESSION_RE.test(text)) {
    // A curl line before any Invoke-* means this is really a curl file
    const firstCurl = text.search(/(^|\n)\s*(?:\S*[$#>]\s+)?curl(\.exe)?\s/i)
    const firstIwr = text.search(IWR_RE)
    if (firstCurl === -1 || (firstIwr !== -1 && firstIwr < firstCurl)) return 'pwsh-iwr'
  }
  if (/(^|[\s=])\^"/.test(text) || /[ \t]\^\r?\n/.test(text)) return 'cmd'
  if (/`\r?\n/.test(text) || /^\s*PS [^\n>]*>/m.test(text)) return 'pwsh'
  if (/(^|\s)curl\.exe(?=\s)/i.test(text) && /\s'/.test(text)) return 'pwsh'
  return 'bash'
}

// Does this text START with a curl / Invoke-WebRequest command (optionally
// behind a prompt, sudo, env vars)? Used to decide whether a paste into the
// URL bar should be parsed as a command.
export function isCurlCommand(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').trimStart()
  if (/^(?:\$\w+\s*=\s*New-Object\s+Microsoft\.PowerShell|(?:Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\s)/i.test(t)) return true
  return /^(?:[^\s]*[$#>%]\s+|PS [^\n>]*>\s*)?(?:(?:sudo|time|env|noglob|command|exec|call|&)\s+|[A-Za-z_]\w*=\S*\s+)*(?:(?:[A-Za-z]:)?[/\\.~][^\s'":]*[/\\])?curl(?:\.exe)?(?=\s|$)/i.test(t)
}

// Does the text contain a curl command on any line? (file import sniffing)
export function containsCurlCommand(text) {
  const t = String(text || '')
  if (IWR_RE.test(t) || PS_SESSION_RE.test(t)) return true
  return t.split(/\r?\n/).some(l => isCurlCommand(l))
}

// ── shared helpers ─────────────────────────────────────────────────────────
const isWS = (c) => c === ' ' || c === '\t' || c === '\n' || c === '\r' || c === '\f' || c === '\v'

function utf8Flush(bytes) {
  if (!bytes.length) return ''
  try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)) }
  catch { return String.fromCharCode(...bytes) }
}

// ── bash tokenizer ─────────────────────────────────────────────────────────
function bashVar(s, i) {
  if (s[i + 1] === '{') {
    const end = s.indexOf('}', i + 2)
    const name = end === -1 ? '' : s.slice(i + 2, end)
    if (/^[A-Za-z_]\w*$/.test(name)) return [`{{${name}}}`, end + 1]
    return null
  }
  const m = /^[A-Za-z_]\w*/.exec(s.slice(i + 1, i + 257))
  return m ? [`{{${m[0]}}}`, i + 1 + m[0].length] : null
}

// $'…' -- i points just past the opening $'
function ansiC(s, i) {
  let out = ''
  let bytes = []
  const flush = () => { out += utf8Flush(bytes); bytes = [] }
  const simple = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '\\': '\\', "'": "'", '"': '"', '?': '?' }
  while (i < s.length && s[i] !== "'") {
    if (s[i] !== '\\') { flush(); out += s[i++]; continue }
    const c = s[i + 1]
    i += 2
    if (c === undefined) { flush(); out += '\\'; break }
    if (c === 'x') {
      const m = /^[0-9a-fA-F]{1,2}/.exec(s.slice(i, i + 2))
      if (m) { bytes.push(parseInt(m[0], 16)); i += m[0].length } else { flush(); out += '\\x' }
      continue
    }
    if (/[0-7]/.test(c)) {
      const m = /^[0-7]{1,3}/.exec(s.slice(i - 1, i + 2))
      bytes.push(parseInt(m[0], 8) & 255); i += m[0].length - 1
      continue
    }
    flush()
    if (c in simple) { out += simple[c]; continue }
    if (c === 'u' || c === 'U') {
      const n = c === 'u' ? 4 : 8
      const m = new RegExp(`^[0-9a-fA-F]{1,${n}}`).exec(s.slice(i, i + n))
      if (m) { try { out += String.fromCodePoint(parseInt(m[0], 16)) } catch { out += '\uFFFD' } i += m[0].length }
      else out += '\\' + c
      continue
    }
    if (c === 'c' && i < s.length) { out += String.fromCharCode(s.charCodeAt(i) & 31); i++; continue }
    out += '\\' + c
  }
  flush()
  return [out, i + 1]
}

function tokenizeBash(s) {
  const cmds = []
  let words = []
  let cur = null
  const add = (v) => { cur = (cur ?? '') + v }
  const push = () => { if (cur !== null) { words.push(cur); cur = null } }
  const endCmd = () => { push(); if (words.length) cmds.push(words); words = [] }
  let i = 0
  while (i < s.length) {
    const c = s[i]
    const n = s[i + 1]
    if (c === '\\') {
      if (n === '\n') { i += 2; continue }
      if (n === '\r' && s[i + 2] === '\n') { i += 3; continue }
      if (n !== undefined) add(n)
      i += 2; continue
    }
    if (c === '\n') { endCmd(); i++; continue }
    if (isWS(c)) { push(); i++; continue }
    if (c === '#' && cur === null) { while (i < s.length && s[i] !== '\n') i++; continue }
    if (c === '>' || c === '<') { endCmd(); i++; continue }
    if (c === ';' || c === '|' || c === '&') {
      // Lenient: an unquoted & or | glued inside a word (an unquoted URL
      // like ?a=1&b=2, very common in docs) is kept literally.
      const sep = cur === null || n === undefined || isWS(n) || n === c || (c === '|' && n === '&')
      if (sep) { endCmd(); i++; continue }
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      const e = end === -1 ? s.length : end
      add(s.slice(i + 1, e)); i = e + 1; continue
    }
    if (c === '$' && n === "'") { const [v, ni] = ansiC(s, i + 2); add(v); i = ni; continue }
    if (c === '$' && n === '"') { i++; continue }   // $"…" locale string == "…"
    if (c === '"') {
      i++
      let v = ''
      while (i < s.length && s[i] !== '"') {
        if (s[i] === '\\' && s[i + 1] !== undefined && '$`"\\\n'.includes(s[i + 1])) {
          if (s[i + 1] !== '\n') v += s[i + 1]
          i += 2; continue
        }
        if (s[i] === '\\' && s[i + 1] === '\r' && s[i + 2] === '\n') { i += 3; continue }
        if (s[i] === '$') { const r = bashVar(s, i); if (r) { v += r[0]; i = r[1]; continue } }
        v += s[i++]
      }
      i++
      add(v); continue
    }
    if (c === '$') { const r = bashVar(s, i); if (r) { add(r[0]); i = r[1]; continue } }
    add(c); i++
  }
  endCmd()
  return cmds
}

// ── Windows cmd.exe tokenizer ──────────────────────────────────────────────
const SEP = '\u0000'

function tokenizeCmd(s) {
  // Layer 1 -- what cmd.exe itself does: ^ escapes, cmd quoting (inside a
  // bare "…" the ^ is literal), & | < > and newlines end the command.
  let out = ''
  let inQ = false
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === '"') { inQ = !inQ; out += c; continue }
    if (c === '\r') continue
    if (inQ) {
      if (c === '\n') { inQ = false; out += SEP; continue }
      out += c; continue
    }
    if (c === '^') {
      let j = i + 1
      if (s[j] === '\r') j++
      if (s[j] === '\n') {
        // ^<newline> = continuation; ^<newline><newline> = literal newline
        let k = j + 1
        if (s[k] === '\r') k++
        if (s[k] === '\n') { out += '\n'; i = k } else { i = j }
        continue
      }
      if (i + 1 < s.length) { out += s[i + 1]; i++ }
      continue
    }
    if (c === '\n' || c === '&' || c === '|' || c === '<' || c === '>') { out += SEP; continue }
    out += c
  }

  // Layer 2 -- how curl.exe (MSVCRT) splits its command line into argv.
  const cmds = []
  let words = []
  let cur = null
  let q = false
  const push = () => { if (cur !== null) { words.push(cur); cur = null } }
  const endCmd = () => { push(); if (words.length) cmds.push(words); words = [] }
  for (let i = 0; i < out.length; i++) {
    const c = out[i]
    if (c === SEP) { q = false; endCmd(); continue }
    if (c === '\\') {
      let n = 0
      while (out[i + n] === '\\') n++
      cur = (cur ?? '')
      if (out[i + n] === '"') {
        cur += '\\'.repeat(Math.floor(n / 2))
        if (n % 2) { cur += '"'; i += n } else { i += n - 1 }
      } else {
        cur += '\\'.repeat(n); i += n - 1
      }
      continue
    }
    if (c === '"') {
      if (q && out[i + 1] === '"') { cur = (cur ?? '') + '"'; i++; continue }
      q = !q; cur = cur ?? ''; continue
    }
    if (!q && (c === ' ' || c === '\t' || c === '\n')) { push(); continue }
    cur = (cur ?? '') + c
  }
  endCmd()
  return cmds
}

// ── PowerShell helpers ─────────────────────────────────────────────────────
const PS_ESC = { 0: '\0', a: '\x07', b: '\b', e: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' }

function psVar(s, i) {
  let m = /^\$\(\s*\[char\]\s*(0x[0-9a-fA-F]+|\d+)\s*\)/i.exec(s.slice(i, i + 40))
  if (m) return [String.fromCodePoint(Number(m[1])), i + m[0].length]
  m = /^\$\{(?:env:)?([A-Za-z_]\w*)\}/i.exec(s.slice(i, i + 260))
  if (m) return [`{{${m[1]}}}`, i + m[0].length]
  m = /^\$(?:env:)?([A-Za-z_]\w*)/i.exec(s.slice(i, i + 260))
  if (m && !/^(true|false|null)$/i.test(m[1])) return [`{{${m[1]}}}`, i + m[0].length]
  return null
}

// Reads a PowerShell string literal at s[i] ('…', "…", @'…'@, @"…"@).
function readPsString(s, i) {
  if (s[i] === '@' && (s[i + 1] === '"' || s[i + 1] === "'")) {
    const q = s[i + 1]
    const nl = s.indexOf('\n', i)
    const start = nl === -1 ? s.length : nl + 1
    const endRe = new RegExp(`\\r?\\n${q}@`, 'g')
    endRe.lastIndex = start - 1
    const m = endRe.exec(s)
    const end = m ? m.index : s.length
    let raw = s.slice(start, end)
    if (q === '"') raw = expandPsDouble(raw)
    return [raw, m ? m.index + m[0].length : s.length]
  }
  const q = s[i]
  i++
  let v = ''
  while (i < s.length) {
    const c = s[i]
    if (q === "'" || q === '\u2019' || q === '\u2018') {
      if (c === "'" || c === '\u2019' || c === '\u2018') {
        if (s[i + 1] === "'") { v += "'"; i += 2; continue }
        return [v, i + 1]
      }
      v += c; i++; continue
    }
    if (c === '`') {
      const n = s[i + 1]
      if (n === 'u' && s[i + 2] === '{') {
        const e = s.indexOf('}', i + 3)
        try { v += String.fromCodePoint(parseInt(s.slice(i + 3, e), 16)) } catch { /* ignore */ }
        i = e + 1; continue
      }
      if (n === '\r' && s[i + 2] === '\n') { i += 3; continue }
      if (n !== undefined && n !== '\n') v += PS_ESC[n] ?? n
      i += 2; continue
    }
    if (c === '"' || c === '\u201C' || c === '\u201D') {
      if (s[i + 1] === '"') { v += '"'; i += 2; continue }
      return [v, i + 1]
    }
    if (c === '$') { const r = psVar(s, i); if (r) { v += r[0]; i = r[1]; continue } }
    v += c; i++
  }
  return [v, i]
}
function expandPsDouble(raw) {
  // here-string body: only ` escapes and $vars apply
  return readPsString('"' + raw.replace(/"/g, '""') + '"', 0)[0]
}

function tokenizePwsh(s) {
  const cmds = []
  let words = []
  let cur = null
  const add = (v) => { cur = (cur ?? '') + v }
  const push = () => { if (cur !== null) { words.push(cur); cur = null } }
  const endCmd = () => { push(); if (words.length) cmds.push(words); words = [] }
  let i = 0
  while (i < s.length) {
    const c = s[i]
    const n = s[i + 1]
    if (c === '`') {
      if (n === '\n') { i += 2; continue }
      if (n === '\r' && s[i + 2] === '\n') { i += 3; continue }
      if (n !== undefined) add(n)
      i += 2; continue
    }
    if (c === '\n') { endCmd(); i++; continue }
    if (isWS(c)) { push(); i++; continue }
    if (c === '#' && cur === null) { while (i < s.length && s[i] !== '\n') i++; continue }
    if (c === ';' || c === '|' || c === '>' || c === '<') { endCmd(); i++; continue }
    if (c === '&' && cur === null) {
      if (n === '&') { endCmd(); i += 2; continue }
      i++; continue   // call operator: & curl.exe …
    }
    if (c === "'" || c === '"' || c === '\u2018' || c === '\u2019' || c === '\u201C' || c === '\u201D' ||
        (c === '@' && cur === null && (n === '"' || n === "'"))) {
      const [v, ni] = readPsString(s, i); add(v); cur = cur ?? ''; i = ni; continue
    }
    if (c === '$') { const r = psVar(s, i); if (r) { add(r[0]); i = r[1]; continue } }
    add(c); i++
  }
  endCmd()
  // Windows PowerShell 5.1 strips bare " when calling native exes, so people
  // write '{\"a\":1}'. If EVERY quote in a word is \-escaped, undo that.
  return cmds.map(ws => ws.map(w => (w.includes('\\"') && !/(^|[^\\])"/.test(w) ? w.replace(/\\"/g, '"') : w)))
}

// ── curl option table ──────────────────────────────────────────────────────
const SHORT = {
  X: '--request', H: '--header', d: '--data', F: '--form', u: '--user', A: '--user-agent',
  e: '--referer', b: '--cookie', o: '--output', c: '--cookie-jar', x: '--proxy', w: '--write-out',
  m: '--max-time', T: '--upload-file', r: '--range', y: '--speed-time', Y: '--speed-limit',
  z: '--time-cond', D: '--dump-header', E: '--cert', K: '--config', C: '--continue-at',
  U: '--proxy-user', Q: '--quote', P: '--ftp-port', t: '--telnet-option',
  G: '--get', I: '--head', s: '--silent', S: '--show-error', L: '--location', k: '--insecure',
  i: '--include', v: '--verbose', f: '--fail', N: '--no-buffer', O: '--remote-name', g: '--globoff',
  4: '--ipv4', 6: '--ipv6', n: '--netrc', j: '--junk-session-cookies', J: '--remote-header-name',
  R: '--remote-time', Z: '--parallel', '#': '--progress-bar', q: '--disable', a: '--append',
  B: '--use-ascii', l: '--list-only', M: '--manual', V: '--version', h: '--help', p: '--proxytunnel',
  0: '--http1.0', 1: '--tlsv1', 2: '--sslv2', 3: '--sslv3',
}
const TAKES_ARG = new Set([
  'request', 'header', 'data', 'data-raw', 'data-binary', 'data-ascii', 'data-urlencode', 'json',
  'form', 'form-string', 'user', 'user-agent', 'referer', 'cookie', 'output', 'cookie-jar', 'proxy',
  'write-out', 'max-time', 'upload-file', 'range', 'speed-time', 'speed-limit', 'time-cond',
  'dump-header', 'cert', 'config', 'continue-at', 'proxy-user', 'quote', 'ftp-port', 'telnet-option',
  'url', 'url-query', 'oauth2-bearer', 'connect-timeout', 'retry', 'retry-delay', 'retry-max-time',
  'limit-rate', 'resolve', 'connect-to', 'cacert', 'capath', 'key', 'key-type', 'cert-type', 'pass',
  'interface', 'dns-servers', 'dns-interface', 'dns-ipv4-addr', 'dns-ipv6-addr', 'max-redirs',
  'max-filesize', 'ciphers', 'tls13-ciphers', 'crlfile', 'pinnedpubkey', 'unix-socket',
  'abstract-unix-socket', 'local-port', 'socks4', 'socks4a', 'socks5', 'socks5-hostname',
  'socks5-gssapi-service', 'preproxy', 'proxy-header', 'proxy-cacert', 'proxy-capath', 'proxy-cert',
  'proxy-cert-type', 'proxy-key', 'proxy-key-type', 'proxy-pass', 'proxy-ciphers',
  'proxy-tls13-ciphers', 'proxy-crlfile', 'proxy-pinnedpubkey', 'proxy-service-name', 'noproxy',
  'trace', 'trace-ascii', 'trace-config', 'stderr', 'netrc-file', 'aws-sigv4', 'expect100-timeout',
  'keepalive-time', 'happy-eyeballs-timeout-ms', 'tls-max', 'etag-save', 'etag-compare', 'proto',
  'proto-default', 'proto-redir', 'variable', 'request-target', 'output-dir', 'create-file-mode',
  'login-options', 'sasl-authzid', 'service-name', 'delegation', 'krb', 'mail-from', 'mail-rcpt',
  'mail-auth', 'hostpubmd5', 'hostpubsha256', 'pubkey', 'egd-file', 'random-file', 'ftp-account',
  'ftp-alternative-to-user', 'ftp-method', 'ftp-ssl-ccc-mode', 'tftp-blksize', 'rate',
  'parallel-max', 'haproxy-clientip', 'ip-tos', 'vlan-priority', 'alt-svc', 'hsts', 'doh-url',
  'curves', 'ssl-sessions', 'ech', 'sigalgs', 'max-time', 'retry-all-errors-max', 'skip-existing-max',
  'tls-earlydata-max', 'engine', 'proxy-user', 'sslv3-max', 'tlsuser', 'tlspassword', 'tlsauthtype',
  'proxy-tlsuser', 'proxy-tlspassword', 'proxy-tlsauthtype', 'xattr-max', 'libcurl', 'form-escape-max',
].map(n => '--' + n))

const looksLikeUrl = (t) => /^(https?|wss?):\/\//i.test(t)
const looksLikeHost = (t) =>
  /^(localhost|[\w-]+(\.[\w-]+)+|\d{1,3}(\.\d{1,3}){3}|\[[0-9a-fA-F:]+\])(:\d+)?([/?#]|$)/i.test(t)

function encodeUrlencodeArg(seg) {
  // curl --data-urlencode / --url-query value forms
  const eqIdx = seg.indexOf('=')
  const atIdx = seg.indexOf('@')
  if (atIdx !== -1 && (eqIdx === -1 || atIdx < eqIdx)) return { value: seg, file: true }
  if (eqIdx === 0) return { value: encodeURIComponent(seg.slice(1)) }
  if (eqIdx > 0) return { value: `${seg.slice(0, eqIdx)}=${encodeURIComponent(seg.slice(eqIdx + 1))}` }
  return { value: encodeURIComponent(seg) }
}

// ── curl argv → request ────────────────────────────────────────────────────
function parseCurlArgs(args) {
  const warnings = []
  const headers = []
  const header = (key, value) => headers.push({ id: uid(), key, value, enabled: true })
  const hasHeader = (k) => headers.some(h => h.key.toLowerCase() === k.toLowerCase())
  let method = null
  let headFlag = false
  let getFlag = false
  let uploadFlag = false
  let basicAuth = null
  const dataParts = []        // { value, json }
  const multipartFields = []
  const explicitUrls = []
  const bare = []
  const urlQueries = []

  const handle = (name, val) => {
    switch (name) {
      case '--request': if (val) method = val.toUpperCase(); break
      case '--url': if (val) explicitUrls.push(val); break
      case '--url-query': if (val != null) urlQueries.push(val); break
      case '--header': {
        if (val == null) break
        if (val.startsWith('@')) { warnings.push(`headers file ${val.slice(1)} can't be read here — add those headers manually`); break }
        const colon = val.indexOf(':')
        if (colon === -1) {
          // "Name;" = send the header with an empty value
          if (val.trim().endsWith(';')) header(val.trim().slice(0, -1).trim(), '')
          break
        }
        const key = val.slice(0, colon).trim()
        const value = val.slice(colon + 1).trim()
        if (!key) break
        if (value === '') break   // "Name:" tells curl to REMOVE that header
        header(key, value)
        break
      }
      case '--data': case '--data-ascii': case '--data-binary':
        if (val == null) break
        if (val.startsWith('@') && val.length > 1) warnings.push(`body is read from file ${val.slice(1)} — paste its contents into the Body tab`)
        dataParts.push({ value: val })
        break
      case '--data-raw': if (val != null) dataParts.push({ value: val }); break
      case '--data-urlencode': {
        if (val == null) break
        const r = encodeUrlencodeArg(val)
        if (r.file) warnings.push(`--data-urlencode reads file ${val} — fill that field manually`)
        dataParts.push({ value: r.value })
        break
      }
      case '--json':
        if (val == null) break
        if (val.startsWith('@') && val.length > 1) warnings.push(`JSON body is read from file ${val.slice(1)} — paste its contents into the Body tab`)
        dataParts.push({ value: val, json: true })
        break
      case '--form': case '--form-string': {
        if (val == null) break
        const eq = val.indexOf('=')
        if (eq === -1) break
        const key = val.slice(0, eq)
        let raw = val.slice(eq + 1)
        if (name === '--form' && raw.startsWith('@')) {
          multipartFields.push({ key, isFile: true, originalPath: raw.slice(1).split(';')[0].replace(/^"|"$/g, '') })
        } else {
          if (name === '--form' && raw.startsWith('<')) warnings.push(`form field "${key}" reads its value from file ${raw.slice(1)} — fill it manually`)
          if (name === '--form') raw = raw.replace(/;(type|filename|headers|encoder)=[^;]*$/i, '')
          multipartFields.push({ key, isFile: false, value: raw })
        }
        break
      }
      case '--user': {
        if (val == null) break
        const colon = val.indexOf(':')
        basicAuth = colon === -1
          ? { username: val, password: '' }
          : { username: val.slice(0, colon), password: val.slice(colon + 1) }
        break
      }
      case '--oauth2-bearer': if (val) header('Authorization', `Bearer ${val}`); break
      case '--user-agent': if (val != null) header('User-Agent', val); break
      case '--referer': {
        const ref = (val || '').replace(/;?auto$/, '')
        if (ref) header('Referer', ref)
        break
      }
      case '--cookie':
        if (val == null) break
        if (val.includes('=')) header('Cookie', val)
        else warnings.push(`cookie file ${val} can't be read here — add a Cookie header manually`)
        break
      case '--get': getFlag = true; break
      case '--head': headFlag = true; break
      case '--upload-file':
        uploadFlag = true
        if (val) warnings.push(`uploads file ${val} — attach it in the Body tab`)
        break
      default: break   // everything else (timeouts, TLS, output, verbosity…) has no request equivalent
    }
  }

  for (let i = 0; i < args.length; i++) {
    const t = args[i]
    if (t === '--') { bare.push(...args.slice(i + 1)); break }
    if (t.startsWith('--') && t.length > 2) {
      const eq = t.indexOf('=')
      if (eq > 2 && TAKES_ARG.has(t.slice(0, eq))) { handle(t.slice(0, eq), t.slice(eq + 1)); continue }
      if (TAKES_ARG.has(t)) { handle(t, args[++i]); continue }
      handle(t)
      continue
    }
    if (t.startsWith('-') && t.length > 1) {
      // short options can be clustered: -sSL, -XPOST, -sH 'a: b'
      for (let k = 1; k < t.length; k++) {
        const long = SHORT[t[k]]
        if (!long) continue
        if (TAKES_ARG.has(long)) {
          const rest = t.slice(k + 1)
          handle(long, rest !== '' ? rest : args[++i])
          break
        }
        handle(long)
      }
      continue
    }
    if (t === '-' || t === '') continue
    bare.push(t)
  }

  let url = explicitUrls[0]
    ?? bare.find(looksLikeUrl)
    ?? (() => { const h = bare.find(looksLikeHost); return h ? `http://${h}` : undefined })()
    ?? bare[0]
    ?? ''

  // user:pass@ embedded in the URL (last @ is the host boundary)
  const credMatch = url.match(/^([a-z][\w+.-]*:\/\/)([^:@/]+):(.+)@([^@]+)$/i)
  if (credMatch) {
    basicAuth = basicAuth || { username: decodeURIComponentSafe(credMatch[2]), password: decodeURIComponentSafe(credMatch[3]) }
    url = credMatch[1] + credMatch[4]
  }

  for (const q of urlQueries) {
    const piece = q.startsWith('+') ? q.slice(1) : encodeUrlencodeArg(q).value
    if (piece) url += (url.includes('?') ? '&' : '?') + piece
  }

  const allJson = dataParts.length > 0 && dataParts.every(p => p.json)
  let body = dataParts.map(p => p.value).join(allJson ? '' : '&')

  if (getFlag && body) {
    url += (url.includes('?') ? '&' : '?') + body
    body = ''
  }

  if (dataParts.some(p => p.json)) {
    if (!hasHeader('Content-Type')) header('Content-Type', 'application/json')
    if (!hasHeader('Accept')) header('Accept', 'application/json')
  }
  if (body && !hasHeader('Content-Type')) {
    // curl itself would send -d data as x-www-form-urlencoded; but a body
    // that is clearly JSON was meant as JSON (and would be mangled into
    // form rows otherwise).
    header('Content-Type', looksLikeJson(body) ? 'application/json' : 'application/x-www-form-urlencoded')
  }

  let bodyType = null
  let importedMultipartFields = []
  if (multipartFields.length) {
    bodyType = 'multipart'
    importedMultipartFields = multipartFields.map(f => ({
      id: uid(), key: f.key, enabled: true,
      type: f.isFile ? 'file' : 'text',
      value: f.isFile ? '' : f.value,
      filePath: f.isFile ? f.originalPath : '',
      fileName: f.isFile ? `${f.originalPath.split(/[\\/]/).pop()} (choose the local file to attach)` : '',
    }))
  }

  if (!method) {
    if (headFlag) method = 'HEAD'
    else if (getFlag) method = 'GET'
    else if (body || multipartFields.length) method = 'POST'
    else if (uploadFlag) method = 'PUT'
    else method = 'GET'
  }

  return { method, url, headers, body, basicAuth, bodyType, multipartFields: importedMultipartFields, warnings }
}

function looksLikeJson(s) {
  const t = s.trim()
  if (!/^[[{]/.test(t)) return false
  try { JSON.parse(t); return true } catch { return false }
}
function decodeURIComponentSafe(s) { try { return decodeURIComponent(s) } catch { return s } }

// Strip prompt / sudo / env-var prefixes; returns curl's own args or null.
const PREFIX_RE = /^(\$|#|>|%|sudo|time|env|noglob|command|exec|call|nohup|&|[A-Za-z_]\w*=.*|.*[$#>%]|-\w+|PS)$/i
function curlArgsOf(words) {
  for (let i = 0; i < Math.min(words.length, 8); i++) {
    if (/^(?:.*[/\\])?curl(?:\.exe)?$/i.test(words[i])) return words.slice(i + 1)
    if (!PREFIX_RE.test(words[i])) return null
  }
  return null
}

// ── PowerShell Invoke-WebRequest / Invoke-RestMethod ───────────────────────
const IWR_SWITCHES = new Set([
  'usebasicparsing', 'skipcertificatecheck', 'skipheadervalidation', 'disablekeepalive', 'passthru',
  'usedefaultcredentials', 'allowunencryptedauthentication', 'skiphttperrorcheck',
  'allowinsecureredirect', 'noproxy', 'resume', 'preservefileauthorizationmetadata',
  'proxyusedefaultcredentials', 'preserveauthorizationonredirect', 'followrellink',
])

function skipPsWS(s, i, allowNewline) {
  while (i < s.length) {
    if (s[i] === '`' && s[i + 1] === '\n') { i += 2; continue }
    if (s[i] === '`' && s[i + 1] === '\r' && s[i + 2] === '\n') { i += 3; continue }
    if (s[i] === ' ' || s[i] === '\t' || s[i] === '\r' || (allowNewline && s[i] === '\n')) { i++; continue }
    if (allowNewline && s[i] === '#') { while (i < s.length && s[i] !== '\n') i++; continue }
    break
  }
  return i
}
const isPsQuote = (c) => c === '"' || c === "'" || c === '\u201C' || c === '\u201D' || c === '\u2018' || c === '\u2019'

function readPsValue(s, i) {
  i = skipPsWS(s, i, false)
  const c = s[i]
  if (c === undefined) return [{ kind: 'none' }, i]
  if (isPsQuote(c) || (c === '@' && (s[i + 1] === '"' || s[i + 1] === "'"))) {
    const [v, ni] = readPsString(s, i)
    return [{ kind: 'str', value: v }, ni]
  }
  if (c === '@' && s[i + 1] === '{') return readPsHash(s, i + 2)
  if (c === '(' || (c === '@' && s[i + 1] === '(') || (c === '$' && s[i + 1] === '(')) {
    // (… "string" …) e.g. ([System.Text.Encoding]::UTF8.GetBytes("…")) -- take the first string inside
    let j = c === '(' ? i + 1 : i + 2
    let depth = 1
    let firstStr = null
    while (j < s.length && depth > 0) {
      if (isPsQuote(s[j]) || (s[j] === '@' && (s[j + 1] === '"' || s[j + 1] === "'"))) {
        const [v, nj] = readPsString(s, j)
        if (firstStr === null) firstStr = v
        j = nj; continue
      }
      if (s[j] === '(') depth++
      else if (s[j] === ')') depth--
      j++
    }
    return [firstStr === null ? { kind: 'expr' } : { kind: 'str', value: firstStr }, j]
  }
  if (c === '[') {
    // type cast like [byte[]] -- skip it and read what follows
    let j = i, depth = 0
    do { if (s[j] === '[') depth++; else if (s[j] === ']') depth--; j++ } while (j < s.length && depth > 0)
    return readPsValue(s, j)
  }
  if (c === '$') {
    const r = psVar(s, i)
    const m = /^\$[\w:]+/.exec(s.slice(i))
    return [{ kind: 'var', value: r ? r[0] : '' }, i + (m ? m[0].length : 1)]
  }
  let j = i
  let v = ''
  while (j < s.length && !isWS(s[j]) && s[j] !== '`' && s[j] !== ';' && s[j] !== '|' && s[j] !== '}' && s[j] !== ')') v += s[j++]
  return [{ kind: 'str', value: v }, j]
}

function readPsHash(s, i) {
  const entries = []
  while (i < s.length) {
    i = skipPsWS(s, i, true)
    while (s[i] === ';') i = skipPsWS(s, i + 1, true)
    if (s[i] === '}') { i++; break }
    if (i >= s.length) break
    let key
    if (isPsQuote(s[i])) { const [k, ni] = readPsString(s, i); key = k; i = ni }
    else { let k = ''; while (i < s.length && !isWS(s[i]) && s[i] !== '=' && s[i] !== '}') k += s[i++]; key = k }
    i = skipPsWS(s, i, false)
    if (s[i] !== '=') { while (i < s.length && s[i] !== '\n' && s[i] !== ';' && s[i] !== '}') i++; continue }
    i++
    const [val, ni] = readPsValue(s, i)
    i = ni
    if (key) entries.push([key, val])
  }
  return [{ kind: 'hash', entries }, i]
}

function parsePowerShellIwr(text) {
  const warnings = []
  const headers = []
  const header = (key, value) => headers.push({ id: uid(), key, value, enabled: true })
  const hasHeader = (k) => headers.some(h => h.key.toLowerCase() === k.toLowerCase())
  const cookies = []

  let m
  const uaRe = /\$\w+\.UserAgent\s*=\s*/g
  while ((m = uaRe.exec(text))) {
    const j = skipPsWS(text, uaRe.lastIndex, false)
    if (isPsQuote(text[j])) header('User-Agent', readPsString(text, j)[0])
  }
  const ckRe = /New-Object\s+System\.Net\.Cookie\s*\(\s*/gi
  while ((m = ckRe.exec(text))) {
    let j = ckRe.lastIndex
    if (!isPsQuote(text[j])) continue
    const [name, j2] = readPsString(text, j)
    j = j2
    while (j < text.length && (isWS(text[j]) || text[j] === ',')) j++
    const [value] = isPsQuote(text[j]) ? readPsString(text, j) : ['']
    cookies.push(`${name}=${value}`)
  }

  const im = IWR_RE.exec(text)
  if (!im) return null
  let i = im.index + im[0].length
  const p = {}
  const positional = []
  while (i < text.length) {
    i = skipPsWS(text, i, false)
    const c = text[i]
    if (c === undefined || c === '\n' || c === ';' || c === '|') break
    if (c === '-' && /[A-Za-z]/.test(text[i + 1] || '')) {
      const nm = /^-([A-Za-z]+)(:?)/.exec(text.slice(i))
      const name = nm[1].toLowerCase()
      i += nm[0].length
      if (IWR_SWITCHES.has(name) && !nm[2]) { p[name] = true; continue }
      const [val, ni] = readPsValue(text, i)
      p[name] = val
      i = ni
      continue
    }
    const [val, ni] = readPsValue(text, i)
    if (ni === i) { i++; continue }
    positional.push(val)
    i = ni
  }

  const str = (v) => (v && (v.kind === 'str' || v.kind === 'var') ? v.value : '')
  const url = str(p.uri) || str(p.url) || str(positional[0])

  if (p.headers?.kind === 'hash') {
    for (const [k, v] of p.headers.entries) {
      // Chrome adds HTTP/2 pseudo-headers here; they aren't real headers
      if (/^:?(authority|method|path|scheme)$/i.test(k)) continue
      header(k, v.kind === 'hash' ? '' : str(v))
    }
  } else if (p.headers) warnings.push('-Headers is a variable — add those headers manually')
  if (p.useragent) header('User-Agent', str(p.useragent))
  if (cookies.length && !hasHeader('Cookie')) header('Cookie', cookies.join('; '))
  if (p.contenttype && !hasHeader('Content-Type')) header('Content-Type', str(p.contenttype))
  if (p.credential) warnings.push('-Credential can\'t be imported — set the Auth tab manually')
  if (p.token) warnings.push('-Token can\'t be imported — set the bearer token in the Auth tab')
  if (p.infile) warnings.push(`uploads file ${str(p.infile)} — attach it in the Body tab`)

  let body = ''
  if (p.body?.kind === 'str') body = p.body.value
  else if (p.body?.kind === 'hash') {
    body = p.body.entries.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(str(v))}`).join('&')
    if (!hasHeader('Content-Type')) header('Content-Type', 'application/x-www-form-urlencoded')
  } else if (p.body) warnings.push('-Body is a variable — paste the body into the Body tab')
  if (body && !hasHeader('Content-Type') && looksLikeJson(body)) header('Content-Type', 'application/json')

  let multipartFields = []
  let bodyType = null
  if (p.form?.kind === 'hash') {
    bodyType = 'multipart'
    multipartFields = p.form.entries.map(([k, v]) => (v.kind === 'str'
      ? { id: uid(), key: k, enabled: true, type: 'text', value: v.value, filePath: '', fileName: '' }
      : { id: uid(), key: k, enabled: true, type: 'file', value: '', filePath: '', fileName: '(choose the local file to attach)' }))
  }

  let method = str(p.method).toUpperCase()
  if (!method) method = body || multipartFields.length ? 'POST' : 'GET'

  return { method, url, headers, body, basicAuth: null, bodyType, multipartFields, warnings }
}

function splitIwrBlocks(text) {
  const blocks = []
  let curr = []
  let hasIwr = false
  for (const line of text.split(/\r?\n/)) {
    const startsBlock = PS_SESSION_RE.test(line) || /^\s*(Invoke-WebRequest|Invoke-RestMethod|iwr|irm)\s/i.test(line)
    if (startsBlock && hasIwr) { blocks.push(curr.join('\n')); curr = []; hasIwr = false }
    curr.push(line)
    if (IWR_RE.test(line)) hasIwr = true
  }
  if (curr.length) blocks.push(curr.join('\n'))
  return blocks.filter(b => IWR_RE.test(b))
}

// ── public API ─────────────────────────────────────────────────────────────
// Every curl / Invoke-WebRequest command in the text, in order.
export function parseCurlAll(raw) {
  const text = String(raw || '').replace(/^\uFEFF/, '')
  const shell = detectShell(text)
  if (shell === 'pwsh-iwr') {
    return splitIwrBlocks(text).map(b => {
      try { return parsePowerShellIwr(b) } catch (e) { return { error: e.message } }
    }).filter(Boolean)
  }
  const tokenize = shell === 'cmd' ? tokenizeCmd : shell === 'pwsh' ? tokenizePwsh : tokenizeBash
  const results = []
  for (const words of tokenize(text)) {
    const args = curlArgsOf(words)
    if (!args) continue
    try { results.push(parseCurlArgs(args)) } catch (e) { results.push({ error: e.message }) }
  }
  return results
}

// The first command in the text (what a paste into the URL bar imports).
export function parseCurl(raw) {
  const first = parseCurlAll(raw).find(r => !r.error)
  return first || { method: 'GET', url: '', headers: [], body: '', basicAuth: null, bodyType: null, multipartFields: [], warnings: [] }
}
