// Preload for the separate player window (used when the player frame can't
// run in its own process). It exposes ONLY the DRM player window calls --
// nothing else of the app's API.
const { contextBridge, ipcRenderer } = require('electron')
contextBridge.exposeInMainWorld('electronAPI', {
  drmPlayer: {
    open    : (cfg) => ipcRenderer.invoke('drm-player-open', cfg),
    browsers: ()    => ipcRenderer.invoke('drm-player-browsers'),
    session : (cfg) => ipcRenderer.invoke('drm-player-session', cfg),   // in-app player traffic through the app
  },
})
