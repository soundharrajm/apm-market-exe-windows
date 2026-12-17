const { app, BrowserWindow, Menu, shell, ipcMain, dialog, session, clipboard, protocol, net } = require('electron')
const { pathToFileURL } = require('url')
const path = require('path')
const fs = require('fs')
const os = require('os')
const crypto = require('crypto')
const readline = require('readline')
const isDev = process.env.NODE_ENV === 'development'

// ── undici: lift the hidden 300s limit ─────────────────────────────────────
// Node's global fetch (undici) has hard-coded defaults of headersTimeout =
// bodyTimeout = 300000ms. Those fire with UND_ERR_HEADERS_TIMEOUT at ~301s no
// matter what the ⏱ timeout in the UI says -- the AbortController below can
// only make a request fail SOONER, never later. So every request now gets its
// own undici Agent whose limits follow that request's timeoutMs.
// Requires: npm install undici@6
let undici = null
try {
  undici = require('undici')
  // Safety net for any other fetch() in this process: no hidden 300s cap.
  undici.setGlobalDispatcher(new undici.Agent({ headersTimeout: 0, bodyTimeout: 0, connectTimeout: 30_000 }))
} catch (e) {
  console.warn('[APM] undici not installed -- requests are capped at 300s. Run: npm install undici@6')
}
const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMER_MS = 2_147_483_647 // setTimeout's own ceiling (~24.8 days)

let mainWindow
// DRM streams play in a browser that has the DRM module (Edge / Chrome /
// Safari); all their traffic still goes through this app (see drmPlayer.js)
const drmPlayer = require('./drmPlayer')
drmPlayer.init({ getWindow: () => mainWindow, undici })
ipcMain.handle('drm-player-open', (_, cfg) => drmPlayer.open(cfg || {}).catch(e => ({ ok: false, message: e?.message || String(e) })))
ipcMain.handle('drm-player-session', (_, cfg) => drmPlayer.session(cfg || {}).catch(() => null))
ipcMain.handle('drm-player-browsers', () => { const b = drmPlayer.findBrowsers(); return { edge: !!b.edge, chrome: !!b.chrome, safari: !!b.safari, platform: process.platform } })

// Ceiling on how much of a response body actually crosses the IPC
// boundary in one piece -- past this, the full body goes to a temp file
// instead (see send-http-request below). 20MB is comfortably larger than
// virtually any normal API response, while still well clear of the
// memory pressure that made a 115MB transfer crash the renderer.
// window / taskbar icon (the installer's icon comes from build/icon.ico)
const APP_ICON = path.join(__dirname, 'icon.ico')
const IPC_TRANSFER_CAP = 20_000_000

// Tracks every temp file created this session so they can all be
// cleaned up on quit -- without this, each large response would leave
// a file behind in the OS temp folder indefinitely.
const pendingTempFiles = new Set()

function createWindow() {
  mainWindow = new BrowserWindow({
    width          : 1400,
    height         : 900,
    minWidth       : 900,
    minHeight      : 600,
    title          : 'API Market',
    icon           : APP_ICON,
    // the app's own background colour: if Windows ever has to repaint the
    // window from scratch you see this instead of a white flash
    backgroundColor: '#f8f8fc',
    webPreferences : {
      // keep timers and rendering at full speed when the window is in the
      // background, so CSV runs and their progress stay live instead of
      // being slowed to once a minute and then catching up on return
      backgroundThrottling: false,
      nodeIntegration : false,
      contextIsolation: true,
      preload         : path.join(__dirname, 'preload.js'),
      webSecurity     : false,
      sandbox         : false,
    },
  })

  // If Chromium's page process dies (e.g. inside the media/DRM pipeline),
  // record why and reload instead of leaving a blank window. Collections,
  // tabs and settings are saved, so a reload loses nothing important.
  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    writeCrashLog(`render process gone: reason=${details.reason} exitCode=${details.exitCode}`)
    if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => { try { mainWindow.reload() } catch { /* ignore */ } }, 300)
    }
  })
  mainWindow.on('unresponsive', () => writeCrashLog('window became unresponsive'))

  session.defaultSession.webRequest.onBeforeSendHeaders((details, callback) => {
    // Case-insensitive lookup, since header casing in details.requestHeaders
    // isn't guaranteed to match exactly what the renderer's fetch() call used.
    const findHeader = (name) => Object.keys(details.requestHeaders).find(k => k.toLowerCase() === name)

    const overrideOriginKey  = findHeader('x-override-origin')
    const overrideRefererKey = findHeader('x-override-referer')

    // A script running in the renderer can never set Origin/Referer
    // directly -- those are forbidden header names under the Fetch spec.
    // But it CAN set a custom header with any other name, like
    // x-override-origin. This interceptor runs in the main process,
    // outside that restriction entirely, so it can promote that custom
    // header into the real Origin/Referer right before the request
    // actually goes out -- then removes the custom header so it never
    // reaches the server itself. Some APIs validate origin/referer
    // server-side and expect them to reflect a real web console rather
    // than this app's own electron:// origin; this is what makes that
    // possible on a per-request basis, without affecting anything that
    // doesn't ask for it.
    if (overrideOriginKey) {
      details.requestHeaders['Origin'] = details.requestHeaders[overrideOriginKey]
      delete details.requestHeaders[overrideOriginKey]
    } else if (!findHeader('origin')) {
      details.requestHeaders['Origin'] = 'electron://api-market'
    }

    if (overrideRefererKey) {
      details.requestHeaders['Referer'] = details.requestHeaders[overrideRefererKey]
      delete details.requestHeaders[overrideRefererKey]
    }

    callback({ requestHeaders: details.requestHeaders })
  })

  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Access-Control-Allow-Origin' : ['*'],
        'Access-Control-Allow-Headers': ['*'],
        'Access-Control-Allow-Methods': ['*'],
      }
    })
  })

  session.defaultSession.setPermissionRequestHandler((_, permission, callback) => callback(true))

  if (isDev) {
    mainWindow.loadURL('http://localhost:5173')
    mainWindow.webContents.openDevTools()
  } else {
    mainWindow.loadURL(`file://${path.join(__dirname, '../dist/index.html')}`)
  }

  // ── Key fix: intercept Ctrl+V and send clipboard via IPC ─────────────────
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if ((input.control || input.meta) && input.key === 'v' && input.type === 'keyDown') {
      const text = clipboard.readText()
      if (text) {
        // Send to renderer — SmartUrlBar listens for this
        mainWindow.webContents.send('electron-paste', text)
      }
    }
  })

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http')) shell.openExternal(url)
    return { action: 'deny' }
  })

  mainWindow.on('closed', () => { mainWindow = null })
}

function buildMenu() {
  const template = [
    {
      label: 'API Market',
      submenu: [
        { label: 'About API Market', role: 'about' },
        { type: 'separator' },
        { label: 'Quit', accelerator: 'CmdOrCtrl+Q', click: () => app.quit() },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' }, { role: 'redo' }, { type: 'separator' },
        { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' },
      ],
    },
    {
      label: 'View',
      submenu: [
        { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    {
      label: 'Window',
      submenu: [{ role: 'minimize' }, { role: 'zoom' }, { role: 'close' }],
    },
  ]
  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}

// ── Fix for net::ERR_CERT_COMMON_NAME_INVALID ─────────────────────────────
// This ignores certificate verification errors so staging APIs can be fetched
app.on('certificate-error', (event, webContents, url, error, certificate, callback) => {
  event.preventDefault()
  callback(true) // Allows the request to proceed
})

// Chromium normally throttles background windows and, on Windows, throws
// away the painted image of a covered/minimized window -- which is the white
// page you saw when coming back after long CSV runs. Turn both off.
app.commandLine.appendSwitch('disable-renderer-backgrounding')
app.commandLine.appendSwitch('disable-background-timer-throttling')
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')

// ── Isolated media player ──────────────────────────────────────────────────
// The ▶ player page is served from its own origin (apm-player://app/…). A
// frame from another site runs in a separate renderer process, so if video
// decoding / DRM crashes, only the player frame dies -- the app keeps running.
protocol.registerSchemesAsPrivileged([{
  scheme: 'apm-player',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
}])
app.commandLine.appendSwitch('site-per-process')   // always one process per site (Electron's default, made explicit)

function registerPlayerProtocol() {
  const distDir = path.join(__dirname, '../dist')
  protocol.handle('apm-player', (req) => {
    const { pathname, search } = new URL(req.url)
    // the in-app player's stream / licence requests, sent on by the app
    if (pathname.startsWith('/__px/')) return drmPlayer.forwardRequest(req)
    if (isDev) return net.fetch(`http://localhost:5173${pathname}${search}`)   // Vite dev server
    const file = path.normalize(path.join(distDir, decodeURIComponent(pathname)))
    if (!file.startsWith(distDir)) return new Response('Not found', { status: 404 })
    return net.fetch(pathToFileURL(file).toString())
  })
}

// Is the player frame in the main window really in its own process?
ipcMain.handle('player-isolated', (e) => {
  try {
    const main = e.sender.mainFrame
    const frames = main.framesInSubtree.filter(f => f !== main && String(f.url).startsWith('apm-player:'))
    if (!frames.length) return false
    const ok = frames.every(f => f.osProcessId !== main.osProcessId)
    if (!ok) writeCrashLog('player frame is NOT process-isolated -- using a separate player window')
    return ok
  } catch (err) {
    writeCrashLog(`player-isolated check failed: ${err?.message}`)
    return false
  }
})

// Fallback: play in a small separate window (always its own process).
let playerWindow = null
ipcMain.handle('open-player-window', (_e, props) => {
  if (!playerWindow || playerWindow.isDestroyed()) {
    playerWindow = new BrowserWindow({
      width: 760, height: 560, title: 'API Market — Player', backgroundColor: '#f8f8fc', icon: APP_ICON,
      parent: mainWindow || undefined,
      webPreferences: { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: false, backgroundThrottling: false,
        preload: path.join(__dirname, 'playerPreload.js') },   // only the DRM-player-window calls
    })
    playerWindow.setMenuBarVisibility(false)
    playerWindow.on('closed', () => { playerWindow = null })
    playerWindow.webContents.on('render-process-gone', (_ev, d) => {
      writeCrashLog(`player window process gone: reason=${d.reason} exitCode=${d.exitCode}`)
      try { playerWindow?.close() } catch { /* ignore */ }
      if (mainWindow && !mainWindow.isDestroyed()) {
        dialog.showMessageBox(mainWindow, { type: 'warning', title: 'Player stopped', message: 'The video player crashed while playing this stream.', detail: 'Only the player window closed — the app is fine. This usually means the stream is encrypted (DRM) or uses a codec this build cannot decode.' }).catch(() => {})
      }
    })
  }
  const send = () => playerWindow?.webContents.executeJavaScript(`window.postMessage(${JSON.stringify({ type: 'apm-player-init', props })}, '*')`).catch(() => {})
  playerWindow.webContents.once('did-finish-load', () => setTimeout(send, 300))
  playerWindow.loadURL('apm-player://app/player.html')
  playerWindow.show(); playerWindow.focus()
  return true
})

app.whenReady().then(() => {
  markCutRuns()
  registerPlayerProtocol()
  createWindow()
  buildMenu()
  app.on('activate', () => { if (!mainWindow) createWindow() })
})

app.on('will-quit', () => drmPlayer.stop())
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})

app.on('before-quit', () => {
  for (const filePath of pendingTempFiles) {
    try { fs.unlinkSync(filePath) } catch { /* already gone, or never existed -- nothing to clean up */ }
  }
  pendingTempFiles.clear()
})

// ── crash / error log (userData/crash.log) ────────────────────────────────
const crashLogPath = () => path.join(app.getPath('userData'), 'crash.log')
const writeCrashLog = (line) => { try { fs.appendFileSync(crashLogPath(), `[${new Date().toISOString()}] ${line}\n`) } catch { /* ignore */ } }
ipcMain.on('log-renderer-error', (_, info) => writeCrashLog(`renderer error in ${info?.where}: ${String(info?.message).slice(0, 4000)}`))

// ── CSV run store (userData/csv-runs) ─────────────────────────────────────
// Every CSV run is saved AS IT GOES, so a crash / power cut / restart loses
// at most the one request that was in flight. Per run:
//   <id>.meta.json    small: request id, label, status, cursor, view state
//   <id>.input.json   the loaded ids / CSV rows (written when the list changes)
//   <id>.rows.jsonl   one line per finished row, appended + fsync'd
// Runs are never deleted automatically -- only by csv-run-delete.
const runsDir = () => { const d = path.join(app.getPath('userData'), 'csv-runs'); fs.mkdirSync(d, { recursive: true }); return d }
const safeRunId = (id) => { const s = String(id || ''); if (!/^[\w-]{1,80}$/.test(s)) throw new Error('bad run id'); return s }
const runFile = (id, ext) => path.join(runsDir(), `${safeRunId(id)}.${ext}`)
// write to a temp file, flush, then rename -- a crash mid-write can never
// leave a half-written (corrupt) file behind
const writeAtomic = (file, text) => {
  const tmp = `${file}.${process.pid}.tmp`
  const fd = fs.openSync(tmp, 'w')
  try { fs.writeSync(fd, text); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  fs.renameSync(tmp, file)
}
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch { return null } }
ipcMain.handle('csv-run-save-meta', (_, id, meta) => {
  // a name given in History (csv-run-rename) is kept: progress saves from a
  // running runner don't know about it and must not overwrite it
  const prev = readJson(runFile(id, 'meta.json'))
  const out = { ...meta }
  if (prev && typeof prev.customName === 'string' && prev.customName) out.customName = prev.customName
  else delete out.customName
  writeAtomic(runFile(id, 'meta.json'), JSON.stringify(out)); return true
})
ipcMain.handle('csv-run-rename', (_, id, name) => {
  const prev = readJson(runFile(id, 'meta.json'))
  if (!prev) return false
  const out = { ...prev }
  const n = String(name || '').trim().slice(0, 120)
  if (n) out.customName = n; else delete out.customName
  writeAtomic(runFile(id, 'meta.json'), JSON.stringify(out)); return true
})
ipcMain.handle('csv-run-save-input', (_, id, input) => { writeAtomic(runFile(id, 'input.json'), JSON.stringify(input)); return true })
ipcMain.handle('csv-run-append', (_, id, result) => {
  const fd = fs.openSync(runFile(id, 'rows.jsonl'), 'a')
  try { fs.writeSync(fd, JSON.stringify(result) + '\n'); fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  return true
})
ipcMain.handle('csv-run-reset-results', (_, id) => { writeAtomic(runFile(id, 'rows.jsonl'), ''); return true })
const runSize = (id) => ['meta.json', 'input.json', 'rows.jsonl'].reduce((n, ext) => { try { return n + fs.statSync(runFile(id, ext)).size } catch { return n } }, 0)
ipcMain.handle('csv-run-list', (_, requestId) => {
  const out = []
  for (const f of fs.readdirSync(runsDir())) {
    if (!f.endsWith('.meta.json')) continue
    const m = readJson(path.join(runsDir(), f))
    if (m && m.id && (!requestId || m.requestId === requestId)) { try { m.sizeBytes = runSize(m.id) } catch { /* ignore */ } out.push(m) }
  }
  // newest RUN first -- opening a run or changing its view doesn't reorder the list
  const ranTime = (m) => m.ranAt || m.createdAt || m.updatedAt || 0
  return out.sort((a, b) => ranTime(b) - ranTime(a))
})
// total size of every saved run (all requests)
ipcMain.handle('csv-run-total-size', () => {
  let n = 0
  for (const f of fs.readdirSync(runsDir())) { try { n += fs.statSync(path.join(runsDir(), f)).size } catch { /* ignore */ } }
  return n
})
// auto-delete: runs not touched for more than `days` days. Runs listed in
// keepIds (open in a runner right now) and runs still running are kept.
ipcMain.handle('csv-run-prune', (_, days, keepIds) => {
  const d = Number(days)
  if (!Number.isFinite(d) || d <= 0) return 0
  const cutoff = Date.now() - d * 86400000
  const keep = new Set(Array.isArray(keepIds) ? keepIds : [])
  let removed = 0
  for (const f of fs.readdirSync(runsDir())) {
    if (!f.endsWith('.meta.json')) continue
    const m = readJson(path.join(runsDir(), f))
    const id = m?.id || f.slice(0, -'.meta.json'.length)
    if (keep.has(id) || m?.status === 'running') continue
    if ((m?.updatedAt || m?.createdAt || 0) >= cutoff) continue
    for (const ext of ['meta.json', 'input.json', 'rows.jsonl']) { try { fs.unlinkSync(runFile(id, ext)) } catch { /* gone */ } }
    removed++
  }
  // leftover temp files from a crash during a save
  for (const f of fs.readdirSync(runsDir())) {
    if (f.endsWith('.tmp')) { try { if (fs.statSync(path.join(runsDir(), f)).mtimeMs < Date.now() - 3600000) fs.unlinkSync(path.join(runsDir(), f)) } catch { /* ignore */ } }
  }
  return removed
})
ipcMain.handle('csv-run-load', async (_, id) => {
  const meta = readJson(runFile(id, 'meta.json'))
  if (!meta) return null
  const input = readJson(runFile(id, 'input.json')) || { rows: [], headers: [] }
  // Read the results LINE BY LINE. Reading the whole file as one string broke
  // big runs: past ~512 MB (e.g. 8,000+ rows with large responses) Electron
  // can't hold it as one string, the read failed, the run reopened with no
  // results -- and Resume started again from row 1.
  // Response bodies are also kept within a memory budget while loading: past
  // it, each further body keeps its first part (status, time and pass/fail
  // always stay), the same way the runner itself limits memory during a run.
  const BODY_BUDGET = 250_000_000, TRIM_TO = 50_000
  let bodyUsed = 0, loadError = null
  const results = []
  const file = runFile(id, 'rows.jsonl')
  if (fs.existsSync(file)) {
    const stream = fs.createReadStream(file, { encoding: 'utf8', highWaterMark: 1 << 20 })
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity })
    try {
      for await (const line of rl) {
        if (!line.trim()) continue
        let r
        try { r = JSON.parse(line) } catch { break }   // a line cut off by a crash: stop there
        if (r && typeof r.rawBody === 'string') {
          if (bodyUsed + r.rawBody.length > BODY_BUDGET && r.rawBody.length > TRIM_TO) {
            r.rawBody = r.rawBody.slice(0, TRIM_TO); r.rawBodyTruncated = true; r.bodyTrimmed = true
          }
          bodyUsed += r.rawBody.length
        }
        results.push(r)
      }
    } catch (e) { loadError = e.message || String(e); console.error('[APM] csv-run-load', id, e) }
    finally { rl.close(); stream.destroy() }
  }
  // results are positional (result k = row k); keep only the in-order prefix
  const ordered = []
  for (const r of results) { if (r && r.row === ordered.length + 1) ordered.push(r); else if (r && r.row <= ordered.length) ordered[r.row - 1] = r }
  return { meta, input, results: ordered, ...(loadError ? { loadError } : {}) }
})
// At start nothing can be running yet: a run still marked "running" was cut
// off by a crash / restart, so mark it "interrupted" (its in-flight row is kept)
const markCutRuns = () => {
  try {
    for (const f of fs.readdirSync(runsDir())) {
      if (!f.endsWith('.meta.json')) continue
      const file = path.join(runsDir(), f)
      const m = readJson(file)
      if (m && m.status === 'running') writeAtomic(file, JSON.stringify({ ...m, status: 'interrupted' }))
    }
  } catch { /* ignore */ }
}
// ── Last response of each request, kept across restarts ──
// userData/responses/<requestId>.json, written atomically.
const respDir = () => { const d = path.join(app.getPath('userData'), 'responses'); fs.mkdirSync(d, { recursive: true }); return d }
const respFile = (id) => path.join(respDir(), `${safeRunId(id)}.json`)
ipcMain.handle('resp-save', (_, id, resp) => { writeAtomic(respFile(id), JSON.stringify(resp)); return true })
ipcMain.handle('resp-delete', (_, id) => { try { fs.unlinkSync(respFile(id)) } catch { /* already gone */ } return true })
ipcMain.handle('resp-load-all', () => {
  const out = {}
  let files = []
  try { files = fs.readdirSync(respDir()).filter(f => f.endsWith('.json')) } catch { return out }
  for (const f of files) {
    const r = readJson(path.join(respDir(), f))
    if (!r || typeof r !== 'object') continue
    // a huge response's full body lived in a temp file -- only usable if it's still there
    if (r.fullBodyTempFile && !fs.existsSync(r.fullBodyTempFile)) { delete r.fullBodyTempFile; r.fullBodyLost = true }
    out[f.slice(0, -5)] = r
  }
  return out
})
// delete saved responses older than `days` (the global Keep-history setting)
ipcMain.handle('resp-prune', (_, days) => {
  if (!days || days <= 0) return 0
  const cutoff = Date.now() - days * 86400000
  let n = 0
  try {
    for (const f of fs.readdirSync(respDir())) {
      const file = path.join(respDir(), f)
      try { if (fs.statSync(file).mtimeMs < cutoff) { fs.unlinkSync(file); n++ } } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return n
})

ipcMain.handle('csv-run-delete', (_, id) => {
  for (const ext of ['meta.json', 'input.json', 'rows.jsonl']) { try { fs.unlinkSync(runFile(id, ext)) } catch { /* already gone */ } }
  return true
})

ipcMain.handle('clipboard-read',  ()     => clipboard.readText())
ipcMain.handle('clipboard-write', (_, t) => clipboard.writeText(t))
ipcMain.handle('show-save-dialog', async (_, opts) => dialog.showSaveDialogSync(mainWindow, opts))
ipcMain.handle('show-open-dialog', async (_, opts) => dialog.showOpenDialogSync(mainWindow, opts))
// Actually writes to disk -- previously nothing did this at all for
// downloads; the renderer's <a download> + Blob trick triggers
// Chromium's OWN native save dialog in Electron with no completion
// signal back to the page, so a "Download complete" toast fired right
// after a.click() was really just "the picker opened", not "the file
// was saved" -- confirmed by a real screenshot showing the toast
// already displayed while the save dialog was still open, before the
// user had even clicked Save. Pairing this with show-save-dialog above
// (which DOES wait for the user to actually choose a path or cancel)
// gives the renderer a real save-completed signal to show a toast
// after, instead of an optimistic one.
ipcMain.handle('write-file', async (_, filePath, content) => {
  const fs = require('fs')
  fs.writeFileSync(filePath, content)
  return true
})

// Copies a temp file (created by send-http-request for a response too
// large to safely pass through IPC as one string) directly to the
// user's chosen destination -- via streams, so even a 100MB+ file is
// never held as a single in-memory buffer in either process. This is
// what makes "Download full response" work for a large response
// without ever needing the full body in the renderer's memory at all.
// Reads a bounded byte range from a temp file -- used to pull a large
// response's full body back into the renderer in bounded pieces across
// several IPC calls, rather than one single giant transfer (which is
// what caused the original crash). Spreading it out this way keeps each
// individual IPC serialize/transfer/deserialize step small and safe,
// while still letting the renderer reconstruct the complete body when
// it's explicitly asked for (e.g. opting into full tree view/search on
// a response that's otherwise past IPC_TRANSFER_CAP).
ipcMain.handle('read-temp-file-chunk', async (_, tempFilePath, start, length) => {
  const fd = fs.openSync(tempFilePath, 'r')
  try {
    const buffer = Buffer.alloc(length)
    const bytesRead = fs.readSync(fd, buffer, 0, length, start)
    // Returns the raw bytes (trimmed to what was actually read), NOT a
    // decoded string -- decoding here, chunk by chunk, would corrupt any
    // multi-byte UTF-8 character that happens to straddle a chunk
    // boundary. The renderer concatenates every chunk's raw bytes first,
    // then decodes the complete, correctly-ordered sequence exactly once.
    return bytesRead === length ? buffer : buffer.subarray(0, bytesRead)
  } finally {
    fs.closeSync(fd)
  }
})

ipcMain.handle('save-temp-file-as', async (_, tempFilePath, destPath) => {
  await new Promise((resolve, reject) => {
    const readStream = fs.createReadStream(tempFilePath)
    const writeStream = fs.createWriteStream(destPath)
    readStream.on('error', reject)
    writeStream.on('error', reject)
    writeStream.on('finish', resolve)
    readStream.pipe(writeStream)
  })
  try { fs.unlinkSync(tempFilePath); pendingTempFiles.delete(tempFilePath) } catch { /* already gone */ }
  return true
})

// Sends the actual HTTP request from HERE -- the Node.js main process --
// instead of from the renderer's Chromium fetch(). This is what "full
// Node.js" for this app actually means in practice: Node's own global
// fetch (Electron 28 bundles Node 18+, which has it via undici) has NONE
// of a browser's forbidden-header restrictions. Verified directly against
// a local test server: Node's fetch successfully sent custom Origin and
// Referer headers with zero restriction, where a browser's fetch()
// silently strips/overrides both no matter what a script sets. That's
// what previously required the whole x-override-origin/x-override-referer
// dance in onBeforeSendHeaders above -- with the request originating from
// Node instead of the renderer, that workaround is no longer needed AT
// ALL; Origin/Referer just get set directly like any other header.
//
// One thing that ISN'T browser-specific and still applies here: embedded
// URL credentials (https://user:pass@host) are rejected by undici's
// fetch too -- that's a WHATWG Fetch spec rule enforced by the fetch
// *implementation* itself, not a browser security restriction, so it's
// still stripped and converted to a Basic Authorization header below.
// In-flight single requests by cancel key, so each request tab can cancel
// its own request without touching any other one running at the same time.
const inflightRequests = new Map()
ipcMain.handle('cancel-http-request', (_, key) => {
  const c = inflightRequests.get(key)
  if (!c) return false
  c.cancelledByUser = true
  c.abort()
  return true
})
// multipart/form-data: the renderer sends parts ({ name, isFile, value } or
// { name, isFile:true, filePath, fileName }); the real body (with its
// boundary) can only be built here, where the files can be read.
const MIME_BY_EXT = { json: 'application/json', txt: 'text/plain', csv: 'text/csv', xml: 'application/xml', html: 'text/html', pdf: 'application/pdf',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml',
  mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', zip: 'application/zip', srt: 'text/plain', vtt: 'text/vtt' }
function buildMultipart(parts) {
  const FD = (undici && undici.FormData) || FormData
  const fd = new FD()
  for (const p of parts) {
    if (!p || !p.name) continue
    if (p.isFile) {
      const buf = fs.readFileSync(p.filePath)   // throws a clear "no such file" error if it moved
      const fileName = p.fileName || path.basename(p.filePath)
      const ext = (fileName.split('.').pop() || '').toLowerCase()
      fd.append(p.name, new Blob([buf], { type: MIME_BY_EXT[ext] || 'application/octet-stream' }), fileName)
    } else {
      fd.append(p.name, p.value == null ? '' : String(p.value))
    }
  }
  return fd
}
ipcMain.handle('send-http-request', async (_, { url, method, headers, body, timeoutMs, cancelKey, multipartParts }) => {
  const finalHeaders = { ...(headers || {}) }
  let finalUrl = url

  const credMatch = url.match(/^(https?:\/\/)([^:@\s]+):([^@\s]+)@(.+)$/)
  if (credMatch) {
    finalUrl = credMatch[1] + credMatch[4]
    finalHeaders['Authorization'] = 'Basic ' + Buffer.from(`${credMatch[2]}:${credMatch[3]}`).toString('base64')
  }

  const effTimeoutMs = Math.min(Number(timeoutMs) > 0 ? Number(timeoutMs) : DEFAULT_TIMEOUT_MS, MAX_TIMER_MS)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), effTimeoutMs)
  if (cancelKey) inflightRequests.set(cancelKey, controller)
  // Per-request undici limits = the UI timeout (instead of the fixed 300s)
  const dispatcher = undici
    ? new undici.Agent({ headersTimeout: effTimeoutMs, bodyTimeout: effTimeoutMs, connectTimeout: Math.min(effTimeoutMs, 30_000) })
    : undefined
  const doFetch = undici ? undici.fetch : fetch
  const t0 = Date.now()
  // DevTools' Network tab (opened on the renderer) can never show this
  // request -- it happens entirely in THIS process, via Node's own
  // fetch, which never touches the renderer's Chromium networking stack
  // at all. This is the only visibility into it without a custom in-app
  // panel (see the network-log-entry IPC event below for that).
  console.log(`[APM] → ${method} ${finalUrl}`)
  // multipart: fetch sets "Content-Type: multipart/form-data; boundary=…"
  // itself, so any hand-set Content-Type must go
  let reqBody = body || undefined
  if (Array.isArray(multipartParts) && multipartParts.length) {
    for (const k of Object.keys(finalHeaders)) if (k.toLowerCase() === 'content-type') delete finalHeaders[k]
  }
  try {
    if (Array.isArray(multipartParts) && multipartParts.length) reqBody = buildMultipart(multipartParts)
    const resp = await doFetch(finalUrl, {
      method,
      headers: finalHeaders,
      body: reqBody,
      signal: controller.signal,
      ...(dispatcher ? { dispatcher } : {}),
    })
    const text = await resp.text()
    const respHeaders = {}
    resp.headers.forEach((v, k) => { respHeaders[k] = v })
    const durationMs = Date.now() - t0
    console.log(`[APM] ← ${resp.status} ${resp.statusText} (${durationMs}ms, ${text.length.toLocaleString()} bytes) ${finalUrl}`)
    if (mainWindow) {
      mainWindow.webContents.send('network-log-entry', {
        method, url: finalUrl, status: resp.status, statusText: resp.statusText,
        durationMs, size: Buffer.byteLength(text, 'utf8'),
        requestHeaders: finalHeaders, responseHeaders: respHeaders,
        timestamp: Date.now(), error: null,
      })
    }

    // A response this large held simultaneously in three places at once
    // -- this process's own copy, an IPC serialization buffer, AND the
    // renderer's deserialized copy after that -- is what was actually
    // crashing the renderer (a white screen), not simply holding 115MB
    // in the renderer alone (which worked fine before requests moved
    // into this Node.js process; that extra serialize/transfer/
    // deserialize hop is the NEW cost this migration added on top).
    // Past this cap, the full body goes to a temp file instead of
    // through IPC at all -- "Download full response" still works, via a
    // direct file copy (see save-temp-file-as below) that never needs
    // the full string in the renderer's memory to begin with.
    if (text.length > IPC_TRANSFER_CAP) {
      const tempFilePath = path.join(os.tmpdir(), `apm-response-${crypto.randomUUID()}.txt`)
      fs.writeFileSync(tempFilePath, text)
      pendingTempFiles.add(tempFilePath)
      return {
        status: resp.status, statusText: resp.statusText, headers: respHeaders,
        body: text.slice(0, IPC_TRANSFER_CAP),
        ipcTruncated: true, fullLength: Buffer.byteLength(text, 'utf8'), tempFilePath, durationMs,
      }
    }
    return { status: resp.status, statusText: resp.statusText, headers: respHeaders, body: text, durationMs }
  } catch (err) {
    // Node's fetch (undici) wraps EVERY network-level failure -- DNS
    // resolution, connection refused, TLS/certificate problems, an
    // aborted timeout -- into the same generic "TypeError: fetch
    // failed", with the ACTUAL reason nested in err.cause (confirmed
    // directly: a real DNS failure surfaces as err.cause.code ===
    // 'ENOTFOUND', with the specific hostname in the message). Without
    // unpacking that here, the renderer -- and ultimately Electron's own
    // IPC error wrapping -- only ever sees the opaque top-level message,
    // which tells the person nothing about what actually failed.
    const code = err.cause?.code || err.code
    const reasons = {
      ENOTFOUND: `Could not resolve this hostname -- it may not exist, or there's a DNS/network issue reaching it.`,
      ECONNREFUSED: `Connection refused -- nothing is listening at this host/port, or a firewall is blocking it.`,
      ECONNRESET: `Connection reset by the server -- it closed the connection unexpectedly.`,
      CERT_HAS_EXPIRED: `The server's SSL certificate has expired.`,
      DEPTH_ZERO_SELF_SIGNED_CERT: `The server is using a self-signed certificate that isn't trusted.`,
      UNABLE_TO_VERIFY_LEAF_SIGNATURE: `Couldn't verify the server's SSL certificate chain.`,
      ETIMEDOUT: `The connection timed out before the server responded.`,
      UND_ERR_HEADERS_TIMEOUT: `No response headers received within ${effTimeoutMs / 1000}s.`,
      UND_ERR_BODY_TIMEOUT: `The response body stalled for more than ${effTimeoutMs / 1000}s.`,
      UND_ERR_CONNECT_TIMEOUT: `Could not connect to the server within ${Math.min(effTimeoutMs, 30_000) / 1000}s.`,
    }
    const reason = err.name === 'AbortError'
      ? (controller.cancelledByUser ? 'Cancelled' : `Request timed out after ${effTimeoutMs / 1000}s`)
      : (reasons[code] || err.cause?.message || err.message)
    console.log(`[APM] ✗ ${method} ${finalUrl} -- ${reason}`)
    if (mainWindow) {
      mainWindow.webContents.send('network-log-entry', {
        method, url: finalUrl, status: 0, statusText: 'Error',
        durationMs: Date.now() - t0, size: 0,
        requestHeaders: finalHeaders, responseHeaders: {},
        timestamp: Date.now(), error: reason,
      })
    }
    return {
      networkError: true,
      message: reason,
      code: code || null,
      raw: err.cause?.message || err.message,
    }
  } finally {
    clearTimeout(timer)
    if (cancelKey && inflightRequests.get(cancelKey) === controller) inflightRequests.delete(cancelKey)
    if (dispatcher) dispatcher.close().catch(() => {})
  }
})