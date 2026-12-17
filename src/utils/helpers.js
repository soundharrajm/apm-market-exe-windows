import { parseCurl, parseCurlAll, isCurlCommand, containsCurlCommand } from './curl.js'
import { loadAll as yamlLoadAll, CORE_SCHEMA, types as yamlTypes } from 'js-yaml'

// Plain YAML types + merge keys (`<<: *base`, common in OpenAPI files).
// Deliberately NOT the default schema: that one converts unquoted dates
// (`version: 2024-01-01`) into Date objects.
const YAML_SCHEMA = CORE_SCHEMA.extend({ implicit: [yamlTypes.merge] })

// ── uid ────────────────────────────────────────────────────────────────────
export const uid = () => Math.random().toString(36).slice(2, 10)

// ── detect Electron ────────────────────────────────────────────────────────
export const isElectron = () =>
  typeof window !== 'undefined' && window.electronAPI?.isElectron === true

// ── backend URL ────────────────────────────────────────────────────────────
// Request timeout chosen in the ⏱ control (RequestEditor stores seconds in
// localStorage 'apm_timeout'). Used by the CSV / collection runners so they
// honour the same setting instead of a hard-coded 30s.
export const getSavedTimeoutMs = () => {
  try {
    const s = parseInt(localStorage.getItem('apm_timeout') || '30', 10)
    return Number.isFinite(s) && s > 0 ? s * 1000 : 30000
  } catch { return 30000 }
}

export const getApiUrl = () => {
  const stored = localStorage.getItem('apiforge_backend_url')
  return (stored || import.meta.env.VITE_API_URL || '').replace(/\/$/, '')
}

// ── proxy URL ──────────────────────────────────────────────────────────────
// In Electron — call APIs directly (no proxy needed)
// In browser  — call through Vercel proxy to avoid CORS
export const getProxyUrl = () => {
  if (isElectron()) return null   // null = call directly
  return (import.meta.env.VITE_API_URL || '').replace(/\/$/, '')
}

// ── Response body size guard ─────────────────────────────────────────────────
// A response body of unbounded size gets stored in React state, JSON.parse'd,
// AND (if it parses) rendered as one React component PER key/array item in
// JsonTreeView -- for a large real-world catalog feed (seen in practice:
// several hundred MB, tens of thousands of array entries), that combination
// is what actually crashes/freezes the renderer, not the network fetch
// itself. Capping the STRING before it's ever stored fixes both problems at
// once: JSON.parse either fails outright on the now-truncated JSON (falling
// back to the cheap raw-text view automatically) or succeeds on a body that
// was already small enough to be safe to fully parse and tree-render.
export const MAX_RESPONSE_CHARS = 3_000_000   // ~3MB of text -- large enough for virtually any normal API response, small enough that JSON.parse + a full tree render of it stays well within safe renderer memory/time
export function truncateResponseBody(text) {
  if (typeof text !== 'string' || text.length <= MAX_RESPONSE_CHARS) {
    return { body: text, truncated: false, originalLength: text?.length ?? 0 }
  }
  return { body: text.slice(0, MAX_RESPONSE_CHARS), truncated: true, originalLength: text.length }
}

// ── File download with an HONEST completion signal ───────────────────────────
// The previous approach (Blob + <a download> + a.click()) works correctly in
// a plain browser, where that usually saves straight to the default
// Downloads folder with no picker at all -- but in ELECTRON specifically,
// Chromium's OWN native save dialog appears instead, entirely outside the
// renderer's control, with no completion signal back to the page. A
// "Download complete" toast fired right after a.click() was really only
// ever "the picker opened" -- confirmed by a real screenshot showing the
// toast already displayed while that save dialog was still open, before the
// user had even clicked Save (they could still have hit Cancel).
//
// In Electron, this instead: (1) waits for showSaveDialog to actually
// resolve -- which only happens once the user picks a path or cancels --
// then (2) writes the file via the write-file IPC handler, and only THEN
// reports success. A browser (no window.electronAPI) falls back to the
// original Blob approach unchanged, since that one usually has no picker
// to wait on in the first place.
// "Save as type" in the save dialog follows the file's own extension, so a
// .csv download offers "CSV UTF-8 (Comma delimited)" -- not JSON.
const SAVE_TYPES = {
  csv : { name: 'CSV UTF-8 (Comma delimited)', extensions: ['csv'] },
  json: { name: 'JSON', extensions: ['json'] },
  txt : { name: 'Text', extensions: ['txt'] },
  xml : { name: 'XML', extensions: ['xml'] },
  html: { name: 'HTML', extensions: ['html', 'htm'] },
  tsv : { name: 'TSV (Tab delimited)', extensions: ['tsv'] },
}
export const saveDialogFilters = (filename) => {
  const ext = (String(filename || '').match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase()
  const key = ext === 'htm' ? 'html' : ext
  const first = SAVE_TYPES[key] || (ext ? { name: `${ext.toUpperCase()} file`, extensions: [ext] } : null)
  return [...(first ? [first] : []), { name: 'All Files', extensions: ['*'] }]
}

export async function downloadFile(filename, content) {
  if (isElectron() && window.electronAPI?.showSaveDialog && window.electronAPI?.writeFile) {
    // showSaveDialogSync (wrapped by the main process's IPC handler)
    // resolves with either the chosen path, or undefined if the user
    // cancelled -- per Electron's own documented contract for that API.
    const chosenPath = await window.electronAPI.showSaveDialog({
      defaultPath: filename,
      filters: saveDialogFilters(filename),
    })
    if (!chosenPath) return { saved: false, cancelled: true }
    await window.electronAPI.writeFile(chosenPath, content)
    return { saved: true, path: chosenPath, name: chosenPath.split(/[\\/]/).pop() }
  }
  const blob = new Blob([content], { type: 'application/octet-stream' })
  const a = document.createElement('a')
  a.href = URL.createObjectURL(blob)
  a.download = filename
  a.click()
  URL.revokeObjectURL(a.href)
  return { saved: true, path: null, name: filename }
}

// For responses too large to safely hold in the renderer as a single
// string (see send-http-request's IPC_TRANSFER_CAP in electron/main.js)
// -- the full body already lives in a temp file on disk. Uses
// saveTempFileAs, a direct stream-based disk-to-disk copy that happens
// entirely within the main process, rather than downloadFile's
// writeFile call, which would require sending the full (potentially
// 100MB+) content through IPC as a string all over again just to save
// it -- the exact same transfer that made the response too large to
// hold in the renderer as a string in the first place.
export async function downloadTempFile(filename, tempFilePath) {
  if (!isElectron() || !window.electronAPI?.showSaveDialog || !window.electronAPI?.saveTempFileAs) {
    throw new Error('Downloading this large a response requires the desktop app.')
  }
  const chosenPath = await window.electronAPI.showSaveDialog({
    defaultPath: filename,
    filters: saveDialogFilters(filename),
  })
  if (!chosenPath) return { saved: false, cancelled: true }
  await window.electronAPI.saveTempFileAs(tempFilePath, chosenPath)
  return { saved: true, path: chosenPath, name: chosenPath.split(/[\\/]/).pop() }
}

// Reconstructs a large response's full body on demand -- reads the temp
// file back in bounded chunks across several IPC calls (each individual
// transfer stays small and safe) rather than one giant transfer, which
// is what caused the original crash. Concatenates every chunk's raw
// bytes first and decodes UTF-8 exactly once at the very end, so a
// multi-byte character (this app's real data includes Tamil/Chinese
// text) straddling a chunk boundary decodes correctly rather than
// getting corrupted at that boundary. Deliberately opt-in (called only
// when the person explicitly asks for full tree view/search on a
// response this large), not automatic -- most large responses never
// need this at all, and the memory/time cost of reassembling 100MB+
// should be something the person chooses, not something that happens
// on every single large response whether they want it or not.
const CHUNK_SIZE = 5_000_000
export async function loadFullBodyFromTempFile(tempFilePath, totalLength, onProgress) {
  if (!isElectron() || !window.electronAPI?.readTempFileChunk) {
    throw new Error('Loading the full response requires the desktop app.')
  }
  const chunks = []
  let offset = 0
  while (offset < totalLength) {
    const length = Math.min(CHUNK_SIZE, totalLength - offset)
    const chunk = await window.electronAPI.readTempFileChunk(tempFilePath, offset, length)
    // IPC hands back whatever it received as a Node Buffer -- structured
    // clone across the boundary lands it in the renderer as a Uint8Array
    // (or an object shaped like one); wrapping in Uint8Array normalizes
    // either case before concatenation.
    chunks.push(chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk))
    offset += length
    if (onProgress) onProgress(Math.min(100, Math.round((offset / totalLength) * 100)))
  }
  const combined = new Uint8Array(totalLength)
  let pos = 0
  for (const chunk of chunks) { combined.set(chunk, pos); pos += chunk.length }
  return new TextDecoder('utf-8').decode(combined)
}

// ── cURL parser ────────────────────────────────────────────────────────────
// Lives in ./curl.js (bash, $'…', Windows cmd ^-escaped, PowerShell curl.exe
// and Invoke-WebRequest). Re-exported here so existing imports keep working.
export { parseCurl, parseCurlAll, isCurlCommand, containsCurlCommand }

// ── cURL builder ───────────────────────────────────────────────────────────
// `resolve` (optional): the same {{var}} resolver used for sending. Before,
// only the URL was resolved, so headers came out as 'Bearer {{token}}'.
export function buildCurl(request, resolvedUrl, resolve = (v) => v) {
  const R = (v) => pmStr(resolve(pmStr(v)))
  const parts = [`curl -X ${request.method} '${resolvedUrl}'`]
  const auth = request.auth || {}
  // Same reasoning as sendReq in App.jsx: a plain header named
  // "authorization" and the dedicated Auth tab both produce the same
  // -H 'Authorization: ...' line -- whenever Auth is actually configured,
  // it takes precedence and the plain header (regardless of how it got
  // there -- manually typed, or left over from before an Authorization
  // header was ever extracted into Auth) gets skipped rather than
  // duplicated alongside it.
  ;(request.headers || []).filter(h => h.enabled && h.key && !(auth.type !== 'none' && h.key.toLowerCase() === 'authorization')).forEach(h => {
    parts.push(`  -H '${R(h.key)}: ${R(h.value)}'`)
  })
  if (auth.type === 'bearer' && auth.token) parts.push(`  -H 'Authorization: Bearer ${R(auth.token)}'`)
  if (auth.type === 'basic' && auth.username) parts.push(`  -H 'Authorization: Basic ${btoa(R(auth.username) + ':' + R(auth.password))}'`)
  if (auth.type === 'apikey' && auth.key && auth.in === 'header') parts.push(`  -H '${R(auth.key)}: ${R(auth.value)}'`)
  if (!['GET','HEAD'].includes(request.method) && request.bodyType !== 'none') {
    if (request.bodyType === 'form') {
      const formPairs = (request.formFields || [])
        .filter(f => f.enabled && f.key)
        .map(f => `${encodeURIComponent(R(f.key))}=${encodeURIComponent(R(f.value))}`)
      if (formPairs.length) {
        parts.push(`  -H 'Content-Type: application/x-www-form-urlencoded'`)
        parts.push(`  -d '${formPairs.join('&').replace(/'/g, "\\'")}'`)
      }
    } else if (request.bodyType === 'multipart') {
      // Real curl -F sets its own multipart/form-data;boundary=... header
      // automatically -- deliberately NOT adding a Content-Type header
      // here, the same reasoning as parseCurl's import side: a manually
      // written boundary-less (or wrong-boundary) header would be
      // actively incorrect, not just redundant.
      ;(request.multipartFields || []).filter(f => f.enabled && f.key).forEach(f => {
        if (f.type === 'file') {
          if (f.filePath) parts.push(`  -F '${R(f.key)}=@${f.filePath.replace(/'/g, "\\'")}'`)
          else if (f.postmanSrc) parts.push(`  -F '${R(f.key)}=@${f.postmanSrc.replace(/'/g, "\\'")}'`)   // imported, not linked yet
          // A file field with no path chosen yet has nothing meaningful
          // to export -- silently skipped rather than emitting a -F
          // flag with an empty/placeholder path that would just fail
          // when the exported command is actually run.
        } else {
          parts.push(`  -F '${R(f.key)}=${R(f.value).replace(/'/g, "\\'")}'`)
        }
      })
    } else if (request.body) {
      parts.push(`  -H 'Content-Type: application/json'`)
      parts.push(`  -d '${R(request.body).replace(/'/g, "\\'")}'`)
    }
  }
  return parts.join(' \\\n')
}

// ── CSV parser ─────────────────────────────────────────────────────────────
export function parseCSV(text) {
  const lines = text.split(/\r?\n/).filter(Boolean)
  if (lines.length < 2) return []
  const headers = lines[0].split(',').map(h => h.replace(/^"|"$/g, '').trim())
  return lines.slice(1).map(line => {
    const vals = line.split(',').map(v => v.replace(/^"|"$/g, '').trim())
    const row = {}
    headers.forEach((h, i) => { row[h] = vals[i] ?? '' })
    return row
  })
}

// ══════════════════════════════════════════════════════════════════════════
// IMPORT  —  one entry point: importAnyFile(text, fileName)
// ══════════════════════════════════════════════════════════════════════════
// Supported (auto-detected, never throws):
//   Postman collection v2.0 / v2.1 (incl. minimal hand-written files, and
//     {collection:{...}} API wrappers), Postman collection v1, Postman data
//     dump ({collections, environments, globals}), Postman environment /
//     globals (full or minimal), Insomnia v4 export, OpenAPI 3.x / Swagger 2
//     (JSON or YAML), one or more cURL commands, a JSON array of any of these,
//     and YAML versions of all of the above (incl. multi-document YAML).
// Returns { ok, format, collections: [], envs: [], warnings: [], error }
// Everything returned goes through normalizeCollection()/normalizeEnv(), so
// every request has every field the editor/runners read (no undefined
// .params/.headers/.auth crashes, no non-string values in inputs).

const pmStr = (v) => (v === null || v === undefined ? '' : typeof v === 'string' ? v : typeof v === 'object' ? JSON.stringify(v) : String(v))
const pmEnabled = (row) => !!row && row.disabled !== true && row.enabled !== false
const pmDesc = (d) => (typeof d === 'string' ? d : d && typeof d === 'object' ? pmStr(d.content) : '')
const KNOWN_METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS']
const BODY_TYPES = ['json', 'form', 'multipart', 'raw', 'none']
const EMPTY_AUTH = { type: 'none', token: '', username: '', password: '', key: '', value: '', in: 'header' }
const MAX_DEPTH = 64
const emptyKv = () => ({ id: uid(), key: '', value: '', enabled: false })
const emptyMp = () => ({ id: uid(), key: '', enabled: false, type: 'text', value: '', filePath: '', fileName: '' })

// ── normalizers (also safe to run on collections loaded from localStorage) ─
function normKvRows(rows) {
  const out = (Array.isArray(rows) ? rows : [])
    .filter(r => r && typeof r === 'object')
    .map(r => ({ ...r, id: r.id || uid(), key: pmStr(r.key), value: pmStr(r.value), enabled: r.enabled !== false && r.disabled !== true && !(r.enabled === undefined && !pmStr(r.key)) }))
  if (!out.length || out[out.length - 1].key || out[out.length - 1].value) out.push(emptyKv())
  return out
}

function normMpRows(rows) {
  const out = (Array.isArray(rows) ? rows : [])
    .filter(r => r && typeof r === 'object')
    .map(r => ({
      ...r, id: r.id || uid(), key: pmStr(r.key), enabled: r.enabled !== false && !(r.enabled === undefined && !pmStr(r.key)),
      type: r.type === 'file' ? 'file' : 'text', value: pmStr(r.value),
      filePath: pmStr(r.filePath), fileName: pmStr(r.fileName), postmanSrc: pmStr(r.postmanSrc),
    }))
  if (!out.length || out[out.length - 1].key) out.push(emptyMp())
  return out
}

export function normalizeRequest(r, folderIds) {
  const src = r && typeof r === 'object' ? r : {}
  const method = pmStr(src.method || 'GET').trim().toUpperCase() || 'GET'
  const auth = src.auth && typeof src.auth === 'object' ? { ...EMPTY_AUTH, ...src.auth } : { ...EMPTY_AUTH }
  for (const k of ['token', 'username', 'password', 'key', 'value']) auth[k] = pmStr(auth[k])
  if (!['none', 'bearer', 'basic', 'apikey'].includes(auth.type)) auth.type = 'none'
  if (auth.in !== 'query') auth.in = 'header'
  const folderId = src.folderId && (!folderIds || folderIds.has(src.folderId)) ? src.folderId : null
  return {
    ...src,
    id: src.id || uid(),
    name: pmStr(src.name).trim() || 'Request',
    method,
    url: pmStr(src.url).trim(),
    params: normKvRows(src.params),
    headers: normKvRows(src.headers),
    formFields: normKvRows(src.formFields),
    multipartFields: normMpRows(src.multipartFields),
    body: pmStr(src.body),
    bodyType: BODY_TYPES.includes(src.bodyType) ? src.bodyType : 'none',
    auth,
    folderId,
  }
}

export function normalizeCollection(c) {
  const src = c && typeof c === 'object' ? c : {}
  const seen = new Set()
  const folders = (Array.isArray(src.folders) ? src.folders : [])
    .filter(f => f && typeof f === 'object')
    .map(f => ({ ...f, id: f.id || uid(), name: pmStr(f.name).trim() || 'Folder', parentId: f.parentId || null }))
    .filter(f => (seen.has(f.id) ? false : (seen.add(f.id), true)))
  const ids = new Set(folders.map(f => f.id))
  folders.forEach(f => { if (f.parentId && (!ids.has(f.parentId) || f.parentId === f.id)) f.parentId = null })
  // break parent cycles (a -> b -> a) so Sidebar recursion can't loop forever
  folders.forEach(f => {
    const chain = new Set([f.id]); let p = f.parentId
    while (p) {
      if (chain.has(p)) { f.parentId = null; break }
      chain.add(p); p = folders.find(x => x.id === p)?.parentId || null
    }
  })
  const vars = {}
  if (src.vars && typeof src.vars === 'object' && !Array.isArray(src.vars)) {
    Object.entries(src.vars).forEach(([k, v]) => { if (k) vars[k] = pmStr(v) })
  }
  const reqSeen = new Set()
  const requests = (Array.isArray(src.requests) ? src.requests : []).map(r => {
    const n = normalizeRequest(r, ids)
    if (reqSeen.has(n.id)) n.id = uid()
    reqSeen.add(n.id)
    return n
  })
  return { ...src, id: src.id || uid(), name: pmStr(src.name).trim() || 'Imported Collection', requests, folders, vars }
}

export function normalizeEnv(e) {
  const src = e && typeof e === 'object' ? e : {}
  return { ...src, id: src.id || uid(), name: pmStr(src.name).trim() || 'Imported Environment', vars: normKvRows(src.vars) }
}

// ── {{variable}} resolution incl. Postman dynamic variables ───────────────
const rnd = (n) => Math.floor(Math.random() * n)
const pick = (a) => a[rnd(a.length)]
const guid = () => (typeof crypto !== 'undefined' && crypto.randomUUID)
  ? crypto.randomUUID()
  : 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, c => { const r = rnd(16); return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16) })
const FIRST = ['James', 'Mary', 'Arun', 'Priya', 'Chen', 'Sofia', 'Omar', 'Lena']
const LAST = ['Smith', 'Kumar', 'Garcia', 'Lee', 'Brown', 'Singh', 'Silva', 'Khan']
const DYNAMIC = {
  $guid: guid, $randomUUID: guid,
  $timestamp: () => String(Math.floor(Date.now() / 1000)),
  $isoTimestamp: () => new Date().toISOString(),
  $randomInt: () => String(rnd(1001)),
  $randomAlphaNumeric: () => pick('abcdefghijklmnopqrstuvwxyz0123456789'.split('')),
  $randomBoolean: () => String(Math.random() < 0.5),
  $randomFirstName: () => pick(FIRST), $randomLastName: () => pick(LAST),
  $randomFullName: () => `${pick(FIRST)} ${pick(LAST)}`,
  $randomUserName: () => `${pick(FIRST).toLowerCase()}${rnd(1000)}`,
  $randomEmail: () => `${pick(FIRST).toLowerCase()}.${pick(LAST).toLowerCase()}${rnd(100)}@example.com`,
  $randomPhoneNumber: () => `${100 + rnd(900)}-${100 + rnd(900)}-${1000 + rnd(9000)}`,
  $randomIP: () => `${rnd(256)}.${rnd(256)}.${rnd(256)}.${rnd(256)}`,
  $randomColor: () => pick(['red', 'green', 'blue', 'black', 'white', 'purple']),
  $randomHexColor: () => '#' + rnd(0xffffff).toString(16).padStart(6, '0'),
  $randomWord: () => pick(['alpha', 'bravo', 'delta', 'echo', 'kilo', 'lima', 'nova']),
}
export const resolveDynamicVar = (name) => (DYNAMIC[name] ? DYNAMIC[name]() : undefined)

/**
 * Replace {{name}} using the first map (in order) that has the key.
 * - names may contain dots, dashes, spaces ({{base-url}}, {{api.key}}) —
 *   the old /\{\{(\w+)\}\}/ left those unresolved
 * - "" is a real value (?? not ||)
 * - Postman dynamic vars ({{$guid}}, {{$timestamp}}, ...) are generated
 * - non-string input returns '' instead of throwing on .replace
 */
export const VAR_REGEX = /\{\{\s*([^{}]+?)\s*\}\}/g

// First NON-EMPTY value wins; an empty value only applies when no later
// scope has a real one. So an env placeholder ("token": "") never hides a
// token extracted into collection vars, and an empty collection placeholder
// never hides the real value from the environment. Returns undefined when
// no map defines the key at all.
export function lookupVar(k, ...maps) {
  let empty
  for (const map of maps) {
    if (!map || !Object.prototype.hasOwnProperty.call(map, k)) continue
    const v = map[k]
    if (v === undefined || v === null) continue
    if (String(v) !== '') return String(v)
    empty = ''
  }
  return empty
}

export function resolveTemplate(s, ...maps) {
  if (s === null || s === undefined) return ''
  return String(s).replace(VAR_REGEX, (m, k) => {
    const v = lookupVar(k, ...maps)
    if (v !== undefined) return v
    const dyn = resolveDynamicVar(k)
    return dyn !== undefined ? dyn : m
  })
}

// Env rows ([{key,value,enabled}]) -> { key: value } for enabled rows.
export function envVarMap(env) {
  const map = {}
  ;(Array.isArray(env?.vars) ? env.vars : []).forEach(v => { if (v && v.enabled !== false && v.key) map[v.key] = pmStr(v.value) })
  return map
}

// API Market's own backup ({ collections: [native collections], history })
// -- NOT a Postman dump: native requests carry params/headers ARRAYS
// (Postman v1 requests have `headers` as a string and no `params`).
export function isNativeBackup(d) {
  if (!d || typeof d !== 'object' || !Array.isArray(d.collections) || !d.collections.length) return false
  return d.collections.every(c => c && Array.isArray(c.requests) && !c.order && !c.info && !c.item
    && c.requests.every(r => r && (Array.isArray(r.params) || Array.isArray(r.headers) || 'bodyType' in r)))
}

// ── Postman v2.1 export (full fidelity, round-trips through importAnyFile) ─
export function exportPostmanCollection(col) {
  const kv = (rows) => (rows || []).filter(r => r && r.key).map(r => ({ key: r.key, value: pmStr(r.value), ...(r.enabled === false ? { disabled: true } : {}) }))
  const authOut = (a) => {
    if (!a || a.type === 'none') return undefined
    if (a.type === 'bearer') return { type: 'bearer', bearer: [{ key: 'token', value: a.token, type: 'string' }] }
    if (a.type === 'basic') return { type: 'basic', basic: [{ key: 'username', value: a.username, type: 'string' }, { key: 'password', value: a.password, type: 'string' }] }
    if (a.type === 'apikey') return { type: 'apikey', apikey: [{ key: 'key', value: a.key, type: 'string' }, { key: 'value', value: a.value, type: 'string' }, { key: 'in', value: a.in, type: 'string' }] }
    return undefined
  }
  const bodyOut = (r) => {
    switch (r.bodyType) {
      case 'json': return r.body ? { mode: 'raw', raw: r.body, options: { raw: { language: 'json' } } } : undefined
      case 'raw':  return r.body ? { mode: 'raw', raw: r.body, options: { raw: { language: 'text' } } } : undefined
      case 'form': return { mode: 'urlencoded', urlencoded: kv(r.formFields).map(f => ({ ...f, type: 'text' })) }
      case 'multipart': return {
        mode: 'formdata',
        formdata: (r.multipartFields || []).filter(f => f && f.key).map(f => (f.type === 'file'
          ? { key: f.key, type: 'file', src: f.filePath || f.postmanSrc || '', ...(f.enabled === false ? { disabled: true } : {}) }
          : { key: f.key, value: pmStr(f.value), type: 'text', ...(f.enabled === false ? { disabled: true } : {}) })),
      }
      default: return undefined
    }
  }
  const reqOut = (r) => {
    const query = kv(r.params)
    const qs = query.filter(q => !q.disabled).map(q => `${q.key}${q.value !== '' ? '=' + q.value : ''}`).join('&')
    const raw = pmStr(r.url) + (qs ? (pmStr(r.url).includes('?') ? '&' : '?') + qs : '')
    const request = { method: r.method, header: kv(r.headers), url: { raw, ...(query.length ? { query } : {}) } }
    const auth = authOut(r.auth); if (auth) request.auth = auth
    const body = bodyOut(r); if (body) request.body = body
    return { name: r.name, request }
  }
  const buildItems = (parentId) => [
    ...(col.folders || []).filter(f => (f.parentId ?? null) === parentId).map(f => ({ name: f.name, item: buildItems(f.id) })),
    ...(col.requests || []).filter(r => (r.folderId ?? null) === parentId).map(reqOut),
  ]
  return {
    info: { name: col.name, schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json' },
    item: buildItems(null),
    variable: Object.entries(col.vars || {}).map(([key, value]) => ({ key, value: pmStr(value) })),
  }
}

export function exportPostmanEnvironment(env) {
  return {
    name: env.name,
    values: (env.vars || []).filter(v => v && v.key).map(v => ({ key: v.key, value: pmStr(v.value), type: 'default', enabled: v.enabled !== false })),
    _postman_variable_scope: 'environment',
  }
}

// ── shared URL / auth / body mappers ──────────────────────────────────────
function pmUrlString(url) {
  if (!url) return ''
  if (typeof url === 'string') return url.trim()
  if (typeof url !== 'object') return pmStr(url)
  let raw = url.raw ? pmStr(url.raw).trim() : ''
  if (!raw) {
    const protocol = url.protocol ? `${url.protocol}://` : ''
    const host = Array.isArray(url.host) ? url.host.map(pmStr).join('.') : pmStr(url.host)
    const port = url.port ? `:${url.port}` : ''
    const path = Array.isArray(url.path) ? url.path.map(p => pmStr(typeof p === 'object' ? p?.value : p)).join('/') : pmStr(url.path).replace(/^\//, '')
    raw = `${protocol}${host}${port}${path ? '/' + path : ''}`
  }
  // Postman path variables (/users/:id + url.variable[{key:'id', value:'42'}]).
  // The app has no path-variable editor, so :id becomes the value, or {{id}}
  // (resolvable from env/collection vars) when Postman had no value set.
  for (const v of Array.isArray(url.variable) ? url.variable : []) {
    const key = pmStr(v?.key)
    if (!key) continue
    const val = pmStr(v.value)
    raw = raw.replace(new RegExp(`/:${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|\\?|#|$)`, 'g'), `/${val || `{{${key}}}`}`)
  }
  return raw
}

function pmQueryParams(url, urlStr) {
  if (url && typeof url === 'object' && Array.isArray(url.query)) {
    return url.query.filter(q => q && typeof q === 'object').map(q => ({ id: uid(), key: pmStr(q.key), value: pmStr(q.value), enabled: pmEnabled(q) }))
  }
  return queryFromUrl(urlStr)
}

function queryFromUrl(urlStr) {
  const qi = urlStr.indexOf('?')
  if (qi === -1) return []
  return urlStr.slice(qi + 1).split('#')[0].split('&').filter(Boolean).map(pair => {
    const eq = pair.indexOf('=')
    const dec = (s) => { try { return decodeURIComponent(s.replace(/\+/g, ' ')) } catch { return s } }
    return { id: uid(), key: dec(eq === -1 ? pair : pair.slice(0, eq)), value: dec(eq === -1 ? '' : pair.slice(eq + 1)), enabled: true }
  })
}

// Postman headers: array of {key,value} OR (v1 / some exporters) a
// "Key: value\nKey2: value2" string.
function pmHeaders(h) {
  if (typeof h === 'string') {
    return h.split(/\r?\n/).map(l => l.trim()).filter(Boolean).map(l => {
      const disabled = l.startsWith('//')
      const line = disabled ? l.slice(2).trim() : l
      const i = line.indexOf(':')
      return { id: uid(), key: i === -1 ? line : line.slice(0, i).trim(), value: i === -1 ? '' : line.slice(i + 1).trim(), enabled: !disabled }
    })
  }
  return (Array.isArray(h) ? h : []).filter(x => x && typeof x === 'object')
    .map(x => ({ id: uid(), key: pmStr(x.key ?? x.name), value: pmStr(x.value), enabled: pmEnabled(x) }))
}

// null = not declared at this level (inherit), EMPTY_AUTH = explicit noauth
function pmAuth(ra, warn, where) {
  if (!ra || typeof ra !== 'object' || !ra.type) return null
  const get = (k) => {
    const list = ra[ra.type]
    if (Array.isArray(list)) return pmStr(list.find(x => x && x.key === k)?.value)
    if (list && typeof list === 'object') return pmStr(list[k])
    return ''
  }
  switch (ra.type) {
    case 'noauth': return { ...EMPTY_AUTH }
    case 'bearer': return { ...EMPTY_AUTH, type: 'bearer', token: get('token') || pmStr(Array.isArray(ra.bearer) ? ra.bearer[0]?.value : '') }
    case 'basic':  return { ...EMPTY_AUTH, type: 'basic', username: get('username'), password: get('password') }
    case 'apikey': return { ...EMPTY_AUTH, type: 'apikey', key: get('key'), value: get('value'), in: get('in') === 'query' ? 'query' : 'header' }
    case 'oauth2': {
      const token = get('accessToken')
      if (token) return { ...EMPTY_AUTH, type: 'bearer', token }
      warn(`${where}: OAuth 2.0 without a stored access token — set a Bearer token manually`)
      return { ...EMPTY_AUTH }
    }
    default:
      warn(`${where}: auth type "${ra.type}" isn't supported — imported as No Auth`)
      return { ...EMPTY_AUTH }
  }
}

// Postman formdata row -> MultipartEditor row. Relative file paths
// (Postman "working directory") keep filePath '' + postmanSrc until
// linkPostmanFiles() resolves them; absolute paths are used as-is.
function pmMultipartRows(rows) {
  const out = []
  for (const r of Array.isArray(rows) ? rows : []) {
    if (!r || typeof r !== 'object') continue
    const enabled = pmEnabled(r)
    const isFile = r.type === 'file' || (r.src !== undefined && r.value === undefined)
    if (!isFile) {
      out.push({ id: uid(), key: pmStr(r.key), enabled, type: 'text', value: pmStr(r.value), filePath: '', fileName: '' })
      continue
    }
    const srcs = r.src === undefined || r.src === null ? [] : (Array.isArray(r.src) ? r.src : [r.src])
    const list = srcs.map(pmStr).filter(Boolean)
    if (!list.length) list.push('')
    for (const s of list) {
      const abs = /^([a-zA-Z]:[\\/]|\/|\\\\)/.test(s)
      const base = s.split(/[\\/]/).pop()
      out.push({
        id: uid(), key: pmStr(r.key), enabled, type: 'file', value: '',
        filePath: abs ? s : '',
        fileName: !s ? '' : abs ? base : `${base} (link file: ${s})`,
        postmanSrc: abs ? '' : s,
      })
    }
  }
  return out
}

function rawBodyType(lang, headers) {
  if (lang) return lang === 'json' ? 'json' : 'raw'
  const ct = headers.find(h => h.key.toLowerCase() === 'content-type')?.value.toLowerCase() || ''
  return !ct || ct.includes('json') ? 'json' : 'raw'
}

// Postman test scripts that save a JSON value into a variable become Extract
// rules, e.g.  pm.environment.set("edgeToken", pm.response.json().access_token)
// or  var j = pm.response.json(); pm.collectionVariables.set("id", j.data.id)
// Returns { rules, handled } -- handled = scripts fully turned into rules.
export function pmScriptExtract(events) {
  const rules = [], seen = new Set()
  let handled = 0
  for (const ev of Array.isArray(events) ? events : []) {
    if (!ev || (ev.listen && ev.listen !== 'test')) continue
    const code = Array.isArray(ev.script?.exec) ? ev.script.exec.map(pmStr).join('\n') : pmStr(ev.script?.exec)
    if (!code.replace(/[\s"[\],]/g, '')) continue
    const jsonVars = new Set(['pm.response.json()'])
    for (const m of code.matchAll(/(?:var|let|const)\s+([A-Za-z_$][\w$]*)\s*=\s*pm\.response\.json\(\)/g)) jsonVars.add(m[1])
    let found = 0
    // one call per line; the value runs to the line's last ")" (it may contain "()" itself)
    for (const m of code.matchAll(/pm\.(?:environment|collectionVariables|globals|variables)\.set\(\s*(["'`])([^"'`]+)\1\s*,\s*(.+)\)\s*;?\s*(?:\/\/.*)?$/gm)) {
      const varName = m[2].trim(), expr = m[3].trim()
      const base = [...jsonVars].find(v => expr === v || expr.startsWith(v + '.') || expr.startsWith(v + '['))
      if (!base) continue
      const rest = expr.slice(base.length)
      if (!/^((\.[A-Za-z_$][\w$]*)|(\[\s*(["'`][^"'`]+["'`]|\d+)\s*\]))*$/.test(rest)) continue
      const path = rest.replace(/\[\s*["'`]([^"'`]+)["'`]\s*\]/g, '.$1').replace(/\[\s*(\d+)\s*\]/g, '.$1').replace(/^\./, '')
      if (!path || seen.has(varName)) continue
      seen.add(varName); rules.push({ path, varName }); found++
    }
    if (found) handled++
  }
  return { rules, handled }
}

// ── Postman v2.0 / v2.1 ────────────────────────────────────────────────────
function fromPostmanV2(d, warn) {
  const folders = []
  const requests = []
  let scripts = 0

  const walk = (items, parentFolderId, inheritedAuth, depth, path) => {
    if (depth > MAX_DEPTH) { warn(`${path}: folders nested deeper than ${MAX_DEPTH} levels were skipped`); return }
    for (const it of Array.isArray(items) ? items : []) {
      if (!it || typeof it !== 'object') continue
      const name = pmStr(it.name).trim()
      const pmx = pmScriptExtract(it.event)
      if (Array.isArray(it.event)) scripts += Math.max(0, it.event.filter(e => e?.script?.exec && pmStr(e.script.exec).replace(/[\s"[\],]/g, '')).length - pmx.handled)
      if (Array.isArray(it.item)) {
        const folderId = uid()
        folders.push({ id: folderId, name: name || 'Folder', parentId: parentFolderId })
        walk(it.item, folderId, pmAuth(it.auth, warn, `Folder "${name}"`) || inheritedAuth, depth + 1, `${path}/${name}`)
        continue
      }
      const req = typeof it.request === 'string' ? { url: it.request, method: 'GET' } : (it.request && typeof it.request === 'object' ? it.request : {})
      const fullUrl = pmUrlString(req.url)
      const headers = pmHeaders(req.header)
      const auth = pmAuth(req.auth, warn, `Request "${name}"`) || inheritedAuth || { ...EMPTY_AUTH }

      let body = '', bodyType = 'none', formFields = [], multipartFields = []
      const b = req.body && typeof req.body === 'object' && !req.body.disabled ? req.body : null
      switch (b?.mode) {
        case 'raw':
          body = pmStr(b.raw)
          bodyType = rawBodyType(b.options?.raw?.language, headers)
          break
        case 'urlencoded':
          bodyType = 'form'
          formFields = (Array.isArray(b.urlencoded) ? b.urlencoded : []).filter(Boolean).map(f => ({ id: uid(), key: pmStr(f.key), value: pmStr(f.value), enabled: pmEnabled(f) }))
          break
        case 'formdata':
          bodyType = 'multipart'
          multipartFields = pmMultipartRows(b.formdata)
          break
        case 'graphql': {
          let variables = {}
          try { variables = b.graphql?.variables ? JSON.parse(b.graphql.variables) : {} } catch { /* keep {} */ }
          bodyType = 'json'
          body = JSON.stringify({ query: pmStr(b.graphql?.query), variables }, null, 2)
          break
        }
        case 'file':
          warn(`Request "${name}": binary file body (${pmStr(b.file?.src) || 'no file'}) isn't supported — body left empty`)
          break
        default:
          if (b?.mode) warn(`Request "${name}": body mode "${b.mode}" isn't supported — body left empty`)
      }

      requests.push({
        id: uid(), name: name || 'Request', method: pmStr(req.method || 'GET').toUpperCase(),
        url: fullUrl.split('?')[0],
        params: pmQueryParams(req.url, fullUrl), headers, formFields, multipartFields,
        body, bodyType, auth, folderId: parentFolderId,
        ...(pmx.rules.length ? { extract: pmx.rules } : {}),   // from "pm.*.set(…, pm.response.json()…)" scripts
      })
    }
  }
  if (Array.isArray(d.event)) scripts += d.event.filter(e => e?.script?.exec).length
  walk(d.item, null, pmAuth(d.auth, warn, 'Collection'), 0, '')
  if (scripts) warn(`${scripts} pre-request/test script(s) were not imported (scripts aren't supported)`)

  const vars = {}
  ;(Array.isArray(d.variable) ? d.variable : []).forEach(v => { if (v && v.key && pmEnabled(v)) vars[pmStr(v.key)] = pmStr(v.value) })
  return { id: uid(), name: pmStr(d.info?.name) || pmStr(d.name) || 'Imported Collection', requests, folders, vars }
}

// ── Postman v1 ─────────────────────────────────────────────────────────────
function fromPostmanV1(d, warn) {
  const folders = []
  const reqById = {}
  ;(d.requests || []).forEach(r => { if (r && r.id) reqById[r.id] = r })
  const folderOf = {}
  const v1folders = Array.isArray(d.folders) ? d.folders : []
  const idMap = {}
  v1folders.forEach(f => { if (f?.id) idMap[f.id] = uid() })
  v1folders.forEach(f => {
    if (!f?.id) return
    const parent = v1folders.find(p => (p.folders_order || []).includes(f.id))
    folders.push({ id: idMap[f.id], name: pmStr(f.name) || 'Folder', parentId: parent ? idMap[parent.id] : null })
    ;(f.order || []).forEach(rid => { folderOf[rid] = idMap[f.id] })
  })
  const requests = Object.values(reqById).map(r => {
    const name = pmStr(r.name) || 'Request'
    const url = pmStr(r.url)
    const headers = pmHeaders(r.headerData?.length ? r.headerData : r.headers)
    let body = '', bodyType = 'none', formFields = [], multipartFields = []
    const data = Array.isArray(r.data) ? r.data : []
    if (r.dataMode === 'raw') { body = pmStr(r.rawModeData); bodyType = rawBodyType('', headers) }
    else if (r.dataMode === 'urlencoded') { bodyType = 'form'; formFields = data.map(f => ({ id: uid(), key: pmStr(f.key), value: pmStr(f.value), enabled: pmEnabled(f) })) }
    else if (r.dataMode === 'params') { bodyType = 'multipart'; multipartFields = pmMultipartRows(data.map(f => (f.type === 'file' ? { ...f, src: f.value, value: undefined } : f))) }
    else if (r.dataMode === 'binary') warn(`Request "${name}": binary body isn't supported — body left empty`)
    let auth = { ...EMPTY_AUTH }
    if (r.currentHelper === 'basicAuth') auth = { ...EMPTY_AUTH, type: 'basic', username: pmStr(r.helperAttributes?.username), password: pmStr(r.helperAttributes?.password) }
    else if (r.currentHelper === 'bearerAuth') auth = { ...EMPTY_AUTH, type: 'bearer', token: pmStr(r.helperAttributes?.token) }
    return {
      id: uid(), name, method: pmStr(r.method || 'GET').toUpperCase(), url: url.split('?')[0],
      params: queryFromUrl(url), headers, formFields, multipartFields, body, bodyType, auth,
      folderId: folderOf[r.id] || null,
    }
  })
  return { id: uid(), name: pmStr(d.name) || 'Imported Collection', requests, folders, vars: {} }
}

// ── Postman environment / globals ──────────────────────────────────────────
function fromPostmanEnv(d) {
  return {
    id: uid(),
    name: pmStr(d.name).trim() || (d._postman_variable_scope === 'globals' ? 'Postman Globals' : 'Imported Environment'),
    vars: (Array.isArray(d.values) ? d.values : [])
      .filter(v => v && pmStr(v.key).trim())
      .map(v => ({ id: uid(), key: pmStr(v.key).trim(), value: pmStr(v.value), enabled: pmEnabled(v) })),
  }
}

// ── Insomnia v4 export ─────────────────────────────────────────────────────
function fromInsomnia(d, warn) {
  const res = Array.isArray(d.resources) ? d.resources : []
  const collections = []
  const envs = []
  const byId = {}
  res.forEach(r => { if (r?._id) byId[r._id] = r })
  const toVars = (data) => Object.entries(data && typeof data === 'object' ? data : {})
    .filter(([, v]) => typeof v !== 'object' || v === null)
    .map(([k, v]) => ({ id: uid(), key: k, value: pmStr(v), enabled: true }))
  const ins = (s) => pmStr(s).replace(/\{\{\s*_\.([^}]+?)\s*\}\}/g, '{{$1}}')  // {{ _.baseUrl }} -> {{baseUrl}}

  for (const ws of res.filter(r => r?._type === 'workspace')) {
    const folders = []
    const fmap = {}
    const requests = []
    const walk = (parentId, folderId, depth) => {
      if (depth > MAX_DEPTH) return
      for (const r of res.filter(x => x?.parentId === parentId)) {
        if (r._type === 'request_group') {
          fmap[r._id] = uid()
          folders.push({ id: fmap[r._id], name: pmStr(r.name) || 'Folder', parentId: folderId })
          walk(r._id, fmap[r._id], depth + 1)
        } else if (r._type === 'request') {
          const headers = (r.headers || []).map(h => ({ id: uid(), key: ins(h?.name), value: ins(h?.value), enabled: !h?.disabled }))
          const url = ins(r.url)
          let body = '', bodyType = 'none', formFields = [], multipartFields = []
          const b = r.body || {}
          const mime = pmStr(b.mimeType).toLowerCase()
          if (mime === 'multipart/form-data') {
            bodyType = 'multipart'
            multipartFields = pmMultipartRows((b.params || []).map(p => (p.type === 'file' ? { key: ins(p.name), type: 'file', src: p.fileName, disabled: p.disabled } : { key: ins(p.name), value: ins(p.value), disabled: p.disabled })))
          } else if (mime === 'application/x-www-form-urlencoded') {
            bodyType = 'form'
            formFields = (b.params || []).map(p => ({ id: uid(), key: ins(p.name), value: ins(p.value), enabled: !p.disabled }))
          } else if (b.text !== undefined) {
            body = ins(b.text); bodyType = !mime || mime.includes('json') ? 'json' : 'raw'
          }
          const a = r.authentication || {}
          let auth = { ...EMPTY_AUTH }
          if (a.type === 'bearer') auth = { ...EMPTY_AUTH, type: 'bearer', token: ins(a.token) }
          else if (a.type === 'basic') auth = { ...EMPTY_AUTH, type: 'basic', username: ins(a.username), password: ins(a.password) }
          else if (a.type) warn(`Insomnia request "${pmStr(r.name)}": auth type "${a.type}" imported as No Auth`)
          requests.push({
            id: uid(), name: pmStr(r.name) || 'Request', method: pmStr(r.method || 'GET').toUpperCase(), url: url.split('?')[0],
            params: [...(r.parameters || []).map(p => ({ id: uid(), key: ins(p.name), value: ins(p.value), enabled: !p.disabled })), ...queryFromUrl(url)],
            headers, formFields, multipartFields, body, bodyType, auth, folderId: folderId,
          })
        }
      }
    }
    walk(ws._id, null, 0)
    collections.push({ id: uid(), name: pmStr(ws.name) || 'Insomnia Workspace', requests, folders, vars: {} })
  }
  for (const e of res.filter(r => r?._type === 'environment')) {
    const vars = toVars(e.data)
    if (vars.length) envs.push({ id: uid(), name: pmStr(e.name) || 'Insomnia Environment', vars })
  }
  return { collections, envs }
}

// ── OpenAPI 3.x / Swagger 2 (JSON) ─────────────────────────────────────────
function fromOpenApi(d, warn) {
  const isV3 = !!d.openapi
  let base = ''
  if (isV3) base = pmStr(d.servers?.[0]?.url)
  else if (d.host) base = `${(d.schemes && d.schemes[0]) || 'https'}://${d.host}${pmStr(d.basePath)}`
  base = base.replace(/\/$/, '')
  const vars = { baseUrl: base }
  const deref = (o, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 20) return o
    if (o.$ref && typeof o.$ref === 'string' && o.$ref.startsWith('#/')) {
      const target = o.$ref.slice(2).split('/').reduce((a, k) => a?.[k.replace(/~1/g, '/').replace(/~0/g, '~')], d)
      return deref(target, depth + 1)
    }
    return o
  }
  const example = (schema, depth = 0) => {
    const s = deref(schema)
    if (!s || typeof s !== 'object' || depth > 8) return null
    if (s.example !== undefined) return s.example
    if (s.default !== undefined) return s.default
    if (Array.isArray(s.enum) && s.enum.length) return s.enum[0]
    if (s.allOf) return Object.assign({}, ...s.allOf.map(x => example(x, depth + 1)).filter(x => x && typeof x === 'object'))
    if (s.oneOf || s.anyOf) return example((s.oneOf || s.anyOf)[0], depth + 1)
    switch (s.type) {
      case 'object': case undefined: {
        if (!s.properties) return s.type === 'object' ? {} : null
        const o = {}
        Object.entries(s.properties).forEach(([k, v]) => { o[k] = example(v, depth + 1) })
        return o
      }
      case 'array': return [example(s.items, depth + 1)].filter(x => x !== null)
      case 'integer': case 'number': return 0
      case 'boolean': return false
      default: return s.format === 'date-time' ? new Date(0).toISOString() : 'string'
    }
  }
  const folders = []
  const fmap = {}
  const requests = []
  const folderFor = (tag) => {
    if (!tag) return null
    if (!fmap[tag]) { fmap[tag] = uid(); folders.push({ id: fmap[tag], name: tag, parentId: null }) }
    return fmap[tag]
  }
  for (const [path, item] of Object.entries(d.paths || {})) {
    if (!item || typeof item !== 'object') continue
    for (const m of ['get', 'post', 'put', 'patch', 'delete', 'head', 'options']) {
      const op = item[m]
      if (!op || typeof op !== 'object') continue
      const allParams = [...(item.parameters || []), ...(op.parameters || [])].map(p => deref(p)).filter(Boolean)
      const params = allParams.filter(p => p.in === 'query').map(p => ({ id: uid(), key: pmStr(p.name), value: pmStr(p.example ?? p.schema?.example ?? p.default ?? ''), enabled: !!p.required }))
      const headers = allParams.filter(p => p.in === 'header').map(p => ({ id: uid(), key: pmStr(p.name), value: pmStr(p.example ?? ''), enabled: !!p.required }))
      let body = '', bodyType = 'none', formFields = [], multipartFields = []
      if (isV3 && op.requestBody) {
        const content = deref(op.requestBody)?.content || {}
        const json = Object.keys(content).find(k => k.includes('json'))
        if (json) { bodyType = 'json'; body = JSON.stringify(content[json].example ?? example(content[json].schema) ?? {}, null, 2) }
        else if (content['multipart/form-data']) {
          bodyType = 'multipart'
          const props = deref(content['multipart/form-data'].schema)?.properties || {}
          multipartFields = Object.entries(props).map(([k, v]) => ({ id: uid(), key: k, enabled: true, type: deref(v)?.format === 'binary' ? 'file' : 'text', value: '', filePath: '', fileName: '' }))
        } else if (content['application/x-www-form-urlencoded']) {
          bodyType = 'form'
          const props = deref(content['application/x-www-form-urlencoded'].schema)?.properties || {}
          formFields = Object.keys(props).map(k => ({ id: uid(), key: k, value: '', enabled: true }))
        }
      } else if (!isV3) {
        const bp = allParams.find(p => p.in === 'body')
        const fd = allParams.filter(p => p.in === 'formData')
        if (bp) { bodyType = 'json'; body = JSON.stringify(example(bp.schema) ?? {}, null, 2) }
        else if (fd.length) {
          bodyType = 'multipart'
          multipartFields = fd.map(p => ({ id: uid(), key: pmStr(p.name), enabled: true, type: p.type === 'file' ? 'file' : 'text', value: '', filePath: '', fileName: '' }))
        }
      }
      // /pets/{petId} -> /pets/{{petId}}
      const url = `{{baseUrl}}${path.replace(/\{([^}]+)\}/g, '{{$1}}')}`
      allParams.filter(p => p.in === 'path').forEach(p => { if (!(p.name in vars)) vars[pmStr(p.name)] = pmStr(p.example ?? p.schema?.example ?? '') })
      requests.push({
        id: uid(), name: pmStr(op.summary || op.operationId) || `${m.toUpperCase()} ${path}`,
        method: m.toUpperCase(), url, params, headers, formFields, multipartFields, body, bodyType,
        auth: { ...EMPTY_AUTH }, folderId: folderFor(op.tags?.[0]),
      })
    }
  }
  if (!base) warn('OpenAPI: no server URL found — set {{baseUrl}} in the collection variables')
  const name = pmStr(d.info?.title) || 'OpenAPI Import'
  return { id: uid(), name: d.info?.version ? `${name} (${d.info.version})` : name, requests, folders, vars }
}

// ── cURL (one or many commands) ────────────────────────────────────────────
function fromCurlText(text, fileName, warn) {
  const parsed = parseCurlAll(text)
  const requests = []
  parsed.forEach((c, i) => {
    try {
      if (c.error) throw new Error(c.error)
      ;(c.warnings || []).forEach(w => warn(`cURL #${i + 1}: ${w}`))
      if (!c?.url) { warn(`cURL #${i + 1}: no URL found — skipped`); return }
      const url = pmStr(c.url)
      let auth = { ...EMPTY_AUTH }
      if (c.basicAuth) auth = { ...EMPTY_AUTH, type: 'basic', username: pmStr(c.basicAuth.username), password: pmStr(c.basicAuth.password) }
      let headers = (c.headers || []).filter(h => !(c.basicAuth && h.key.toLowerCase() === 'authorization'))
      // Authorization: Bearer … → the Auth tab (same as pasting into the URL bar)
      const bearer = !c.basicAuth && headers.find(h => h.key.toLowerCase() === 'authorization' && /^Bearer\s+/i.test(h.value))
      if (bearer) {
        auth = { ...EMPTY_AUTH, type: 'bearer', token: bearer.value.replace(/^Bearer\s+/i, '') }
        headers = headers.filter(h => h !== bearer)
      }
      let bodyType = c.bodyType || 'none'
      if (!c.bodyType && c.body) {
        const ct = headers.find(h => h.key.toLowerCase() === 'content-type')?.value.toLowerCase() || ''
        bodyType = ct.includes('x-www-form-urlencoded') ? 'form' : ct && !ct.includes('json') ? 'raw' : 'json'
      }
      const formFields = bodyType === 'form' ? queryFromUrl('?' + pmStr(c.body)) : []
      // curl -F @path: keep the path as a link target, never send it blind
      const multipartFields = (c.multipartFields || []).map(f => (f.type === 'file'
        ? { ...f, filePath: /^([a-zA-Z]:[\\/]|\/)/.test(f.filePath) ? f.filePath : '', postmanSrc: /^([a-zA-Z]:[\\/]|\/)/.test(f.filePath) ? '' : f.filePath }
        : f))
      requests.push({
        id: uid(), name: `${c.method} ${url.replace(/^https?:\/\//, '').split('?')[0].slice(0, 60)}`,
        method: c.method, url: url.split('?')[0], params: queryFromUrl(url), headers,
        formFields, multipartFields, body: bodyType === 'form' ? '' : pmStr(c.body), bodyType, auth, folderId: null,
      })
    } catch (e) {
      warn(`cURL #${i + 1}: could not be parsed (${e.message}) — skipped`)
    }
  })
  return { id: uid(), name: fileName ? fileName.replace(/\.[^.]+$/, '') : 'cURL Import', requests, folders: [], vars: {} }
}

// ── detection + entry point ────────────────────────────────────────────────
function detect(d) {
  if (!d || typeof d !== 'object') return null
  if (Array.isArray(d)) return 'array'
  if (d.collection && typeof d.collection === 'object' && (d.collection.item || d.collection.info)) return 'postman-wrapper'
  if (d.environment && typeof d.environment === 'object' && Array.isArray(d.environment.values)) return 'postman-env-wrapper'
  if (d._type === 'export' && Array.isArray(d.resources)) return 'insomnia'
  if ((d.openapi || d.swagger) && d.paths) return 'openapi'
  if (Array.isArray(d.collections) || Array.isArray(d.environments)) return 'postman-dump'
  if (Array.isArray(d.item) || (d.info && /collection/i.test(pmStr(d.info.schema)))) return 'postman-v2'
  if (Array.isArray(d.requests) && (d.order || d.folders || d.name)) return 'postman-v1'
  if (Array.isArray(d.values)) return d._postman_variable_scope === 'globals' ? 'postman-globals' : 'postman-env'
  return null
}

export function importAnyFile(text, fileName = '') {
  const result = { ok: false, format: '', collections: [], envs: [], warnings: [], error: null }
  const warnings = new Set()
  const warn = (m) => { if (warnings.size < 200) warnings.add(m) }

  try {
    let t = typeof text === 'string' ? text : text == null ? '' : String(text)
    t = t.replace(/^\uFEFF/, '').trim()   // UTF-8 BOM (Windows exports)
    if (!t) { result.error = 'The file is empty'; return result }
    if (t.length > 4_000_000) warn(`Large file (${(t.length / 1048576).toFixed(1)} MB) — saving it may exceed browser storage limits`)

    if (!/^[[{]/.test(t) && !/^\s*(openapi|swagger|asyncapi)\s*:/m.test(t) && containsCurlCommand(t)) {
      const col = fromCurlText(t, fileName, warn)
      if (!col.requests.length) { result.error = 'No valid cURL commands found'; return result }
      result.format = 'curl'
      result.collections.push(col)
    } else {
      let d
      let isYaml = false
      try { d = JSON.parse(t) } catch (jsonErr) {
        // Not JSON -> try YAML (OpenAPI/Swagger .yaml, Insomnia YAML export,
        // or any of the JSON formats written as YAML). YAML_SCHEMA = plain
        // YAML types + merge keys only: no custom tags/functions, dates stay
        // strings.
        const looksYaml = /^\s*(---|%YAML|[^\s#{}[\]][^\n]*:(\s|$))/m.test(t)
        if (!looksYaml) { result.error = `Not valid JSON: ${jsonErr.message}`; return result }
        try {
          const docs = yamlLoadAll(t, null, { schema: YAML_SCHEMA, json: true }).filter(x => x !== null && x !== undefined)
          d = docs.length === 1 ? docs[0] : docs   // multi-document YAML -> array
        } catch (yErr) {
          const where = yErr?.mark ? ` (line ${yErr.mark.line + 1}, column ${yErr.mark.column + 1})` : ''
          result.error = /^\s*[[{]/.test(t)
            ? `Not valid JSON: ${jsonErr.message}`
            : `Not valid JSON or YAML: ${yErr?.reason || yErr?.message || yErr}${where}`
          return result
        }
        if (!d || typeof d !== 'object') { result.error = 'The YAML file has no importable content (expected an object, e.g. an OpenAPI spec)'; return result }
        isYaml = true
      }
      const formats = new Set()
      const handle = (obj, depth) => {
        if (depth > 3) return
        const kind = detect(obj)
        if (kind) formats.add(kind)
        switch (kind) {
          case 'array': obj.forEach(x => handle(x, depth + 1)); break
          case 'postman-wrapper': handle(obj.collection, depth + 1); break
          case 'postman-env-wrapper': handle(obj.environment, depth + 1); break
          case 'postman-dump':
            ;(obj.collections || []).forEach(x => handle(x, depth + 1))
            ;(obj.environments || []).forEach(x => handle(x, depth + 1))
            if (Array.isArray(obj.globals) && obj.globals.length) result.envs.push(fromPostmanEnv({ name: 'Postman Globals', values: obj.globals }))
            break
          case 'postman-v2': result.collections.push(fromPostmanV2(obj, warn)); break
          case 'postman-v1': result.collections.push(fromPostmanV1(obj, warn)); break
          case 'postman-env': case 'postman-globals': result.envs.push(fromPostmanEnv(obj)); break
          case 'insomnia': { const r = fromInsomnia(obj, warn); result.collections.push(...r.collections); result.envs.push(...r.envs); break }
          case 'openapi': result.collections.push(fromOpenApi(obj, warn)); break
          default: break
        }
      }
      handle(d, 0)
      result.format = (isYaml ? 'yaml:' : '') + [...formats].filter(f => f !== 'array').join('+')
      if (!result.collections.length && !result.envs.length) {
        result.error = 'Unrecognised file — expected a Postman collection/environment, Insomnia export, OpenAPI/Swagger (JSON or YAML), or cURL'
        return result
      }
    }

    result.collections = result.collections.map(normalizeCollection)
    result.envs = result.envs.map(normalizeEnv)
    result.collections.forEach(c => {
      const n = unlinkedPostmanFiles(c).length
      if (n) warn(`"${c.name}": ${n} file path(s) need linking — click 📎 on the collection and pick the folder that contains them`)
      if (!c.requests.length) warn(`"${c.name}" has no requests`)
    })
    result.envs.forEach(e => {
      const blank = e.vars.filter(v => v.key && v.enabled && v.value === '').map(v => v.key)
      if (blank.length) warn(`Environment "${e.name}": ${blank.join(', ')} ${blank.length === 1 ? 'is' : 'are'} empty — fill in before sending`)
    })
    result.ok = true
  } catch (e) {
    // Last-resort guard: an importer bug must never crash the app
    result.error = `Import failed: ${e?.message || e}`
    result.collections = []
    result.envs = []
  }
  result.warnings = [...warnings]
  return result
}

// ── backward-compatible wrappers ───────────────────────────────────────────
export function importPostmanCollection(json) {
  const r = importAnyFile(typeof json === 'string' ? json : JSON.stringify(json))
  return r.ok && r.collections[0] ? r.collections[0] : null
}
export function importPostmanEnvironment(json) {
  const r = importAnyFile(typeof json === 'string' ? json : JSON.stringify(json))
  return r.ok && r.envs[0] ? r.envs[0] : null
}
export function importPostmanFile(json) {
  const r = importAnyFile(typeof json === 'string' ? json : JSON.stringify(json))
  if (!r.ok) return null
  if (r.collections[0]) return { kind: 'collection', collection: r.collections[0] }
  if (r.envs[0]) return { kind: 'environment', env: r.envs[0] }
  return null
}

// ── Link Postman-relative file paths to real files ─────────────────────────
// `files` = FileList from <input type="file" webkitdirectory>. Match order:
// exact relative path under the picked folder -> path suffix -> unique name.
export function getLocalFilePath(file) {
  if (!file) return ''
  if (file.path) return file.path
  try { return window.electronAPI?.getPathForFile?.(file) || '' } catch { return '' }
}

export function linkPostmanFiles(collection, files) {
  const norm = (p) => pmStr(p).replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  const list = Array.from(files || []).map(f => {
    const rel = norm(f.webkitRelativePath || f.name)
    return { file: f, rel, relNoRoot: rel.includes('/') ? rel.slice(rel.indexOf('/') + 1) : rel, name: pmStr(f.name).toLowerCase() }
  })
  const byName = {}
  list.forEach(e => { (byName[e.name] = byName[e.name] || []).push(e) })
  const find = (src) => {
    const s = norm(src)
    const base = s.split('/').pop()
    return list.find(e => e.relNoRoot === s || e.rel === s)
      || list.find(e => e.rel.endsWith('/' + s))
      || (byName[base]?.length === 1 ? byName[base][0] : null)
  }
  let linked = 0
  const missing = new Set()
  const requests = (collection?.requests || []).map(r => {
    if (!r.multipartFields?.some(f => f.postmanSrc)) return r
    return {
      ...r,
      multipartFields: r.multipartFields.map(f => {
        if (!f.postmanSrc) return f
        const hit = find(f.postmanSrc)
        const abs = hit ? getLocalFilePath(hit.file) : ''
        if (!abs) { missing.add(f.postmanSrc); return f }
        linked++
        return { ...f, filePath: abs, fileName: hit.file.name, postmanSrc: '' }
      }),
    }
  })
  return { collection: { ...collection, requests }, linked, missing: [...missing] }
}

export function unlinkedPostmanFiles(collection) {
  const set = new Set()
  ;(collection?.requests || []).forEach(r => (r.multipartFields || []).forEach(f => { if (f?.postmanSrc) set.add(f.postmanSrc) }))
  return [...set]
}

// ── newRequest ─────────────────────────────────────────────────────────────
// A copy of a request kept with History / saved CSV runs, so a request that
// was deleted later can be restored exactly (URL, params, headers, body,
// auth, extract rules). Very long bodies are kept shortened to limit storage.
const SNAP_BODY_MAX = 20_000
export const snapshotRequest = (r) => {
  if (!r) return null
  const keep = ({ id, ...row }) => row   // row ids are re-created on restore
  return {
    name: r.name, method: r.method, url: r.url,
    params: (r.params || []).map(keep), headers: (r.headers || []).map(keep),
    formFields: (r.formFields || []).map(keep), multipartFields: (r.multipartFields || []).map(keep),
    body: typeof r.body === 'string' && r.body.length > SNAP_BODY_MAX ? r.body.slice(0, SNAP_BODY_MAX) : (r.body || ''),
    bodyType: r.bodyType, auth: r.auth ? { ...r.auth } : undefined, extract: r.extract ? r.extract.map(x => ({ ...x })) : undefined,
  }
}

export const newRequest = (folderId = null) => ({
  id      : uid(),
  name    : 'New Request',
  method  : 'GET',
  url     : '',
  params  : [{ id: uid(), key: '', value: '', enabled: false }],
  headers : [{ id: uid(), key: '', value: '', enabled: false }],
  // Separate from `params` on purpose -- FORM-mode Body fields used to
  // reuse the exact same array as the Params tab (same rows, same
  // editor), which meant every form field you filled in for the body
  // also silently showed up as a URL query parameter in the Params tab,
  // and vice versa. This is its own array so the two are actually
  // independent, matching what a Postman-style tool's Params vs. Body
  // tabs mean to someone using them.
  formFields: [{ id: uid(), key: '', value: '', enabled: false }],
  body    : '',
  bodyType: 'none',
  auth    : { type: 'none', token: '', username: '', password: '', key: '', value: '', in: 'header' },
  // null = sits at the collection's top level, same as every request
  // did before folders existed -- an existing saved collection with no
  // folders at all still renders exactly as it always did, since every
  // one of its requests already has folderId === undefined, which
  // Sidebar treats identically to null.
  folderId,
})

// ── newCollection ──────────────────────────────────────────────────────────
export const newCollection = (name = 'New Collection') => ({
  id      : uid(),
  name,
  requests: [newRequest()],
  // { id, name, parentId } -- parentId null means top-level. See
  // importPostmanCollection() above for why this is a flat list with
  // parent pointers rather than actually-nested folder objects.
  folders : [],
  vars    : {},
})
