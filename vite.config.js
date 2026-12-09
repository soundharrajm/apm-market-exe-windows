import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { createRequire } from 'module'

const require = createRequire(import.meta.url)

// Optional dependencies: if a package isn't installed yet, the build still
// succeeds -- imports of it get an empty stand-in ({ __missing: true }) and
// the feature shows "run npm install" at runtime instead of breaking the
// whole build. Used for the video player (▶ play view).
function optionalDeps(names) {
  const PREFIX = '\0optional-dep:'
  return {
    name: 'optional-deps',
    enforce: 'pre',
    resolveId(id) {
      if (!names.includes(id)) return null
      try { require.resolve(id); return null }          // installed → normal resolution
      catch {
        this.warn(`"${id}" is not installed — building without it (run "npm install" to enable the feature that uses it).`)
        return PREFIX + id
      }
    },
    load(id) {
      if (id.startsWith(PREFIX)) return 'export const __missing = true; export default { __missing: true }'
      return null
    },
  }
}

export default defineConfig({
  plugins: [optionalDeps(['shaka-player']), react()],
  base: './',
  build: {
    rollupOptions: {
      // player.html = the ▶ media player, loaded in its own process (see IsolatedPlayer.jsx)
      input: { main: 'index.html', player: 'player.html' },
    },
  },
})
