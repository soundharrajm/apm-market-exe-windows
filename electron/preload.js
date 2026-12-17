const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('electronAPI', {
  isElectron    : true,
  platform      : process.platform,
  readClipboard : ()        => ipcRenderer.invoke('clipboard-read'),
  playerIsolated: ()        => ipcRenderer.invoke('player-isolated'),
  openPlayerWindow: (props) => ipcRenderer.invoke('open-player-window', props),
  logError      : (info)    => ipcRenderer.send('log-renderer-error', info),
  writeClipboard: (text)    => ipcRenderer.invoke('clipboard-write', text),
  showSaveDialog: (opts)    => ipcRenderer.invoke('show-save-dialog', opts),
  showOpenDialog: (opts)    => ipcRenderer.invoke('show-open-dialog', opts),
  writeFile     : (path, content) => ipcRenderer.invoke('write-file', path, content),
  saveTempFileAs: (tempFilePath, destPath) => ipcRenderer.invoke('save-temp-file-as', tempFilePath, destPath),
  readTempFileChunk: (tempFilePath, start, length) => ipcRenderer.invoke('read-temp-file-chunk', tempFilePath, start, length),
  sendRequest   : (opts)    => ipcRenderer.invoke('send-http-request', opts),
  cancelRequest : (key)     => ipcRenderer.invoke('cancel-http-request', key),
  // DRM streams: play in Edge / Chrome / Safari, traffic through the app
  drmPlayer: {
    open    : (cfg) => ipcRenderer.invoke('drm-player-open', cfg),
    browsers: ()    => ipcRenderer.invoke('drm-player-browsers'),
    session : (cfg) => ipcRenderer.invoke('drm-player-session', cfg),   // in-app player traffic through the app
  },
  responses: {   // last response of each request, kept across restarts
    save   : (id, resp) => ipcRenderer.invoke('resp-save', id, resp),
    remove : (id)       => ipcRenderer.invoke('resp-delete', id),
    loadAll: ()         => ipcRenderer.invoke('resp-load-all'),
    prune  : (days)     => ipcRenderer.invoke('resp-prune', days),
  },
  // CSV run store -- see the csv-run-* handlers in main.js
  csvRuns: {
    rename      : (id, name) => ipcRenderer.invoke('csv-run-rename', id, name),
    saveMeta    : (id, meta)   => ipcRenderer.invoke('csv-run-save-meta', id, meta),
    saveInput   : (id, input)  => ipcRenderer.invoke('csv-run-save-input', id, input),
    append      : (id, result) => ipcRenderer.invoke('csv-run-append', id, result),
    resetResults: (id)         => ipcRenderer.invoke('csv-run-reset-results', id),
    list        : (requestId)  => ipcRenderer.invoke('csv-run-list', requestId),
    load        : (id)         => ipcRenderer.invoke('csv-run-load', id),
    remove      : (id)         => ipcRenderer.invoke('csv-run-delete', id),
    totalSize   : ()           => ipcRenderer.invoke('csv-run-total-size'),
    prune       : (days, keepIds) => ipcRenderer.invoke('csv-run-prune', days, keepIds),
  },
  onPaste       : (callback) => ipcRenderer.on('electron-paste', (_, text) => callback(text)),
  offPaste      : ()         => ipcRenderer.removeAllListeners('electron-paste'),
  onNetworkLogEntry : (callback) => ipcRenderer.on('network-log-entry', (_, entry) => callback(entry)),
  offNetworkLogEntry: ()         => ipcRenderer.removeAllListeners('network-log-entry'),
})
