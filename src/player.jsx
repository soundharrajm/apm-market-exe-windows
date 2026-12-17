// The ▶ player runs on its own page (player.html), loaded in an iframe from
// a separate origin (apm-player://) so Chromium puts it in its OWN process.
// If the browser's media / decryption pipeline crashes while playing a
// stream, only this frame dies -- the app, its tabs and CSV runs keep going.
//
// Messages from the app (window.parent):
//   { type: 'apm-player-init', props: { url, kind, requestHeaders, manifestText } }
// Messages to the app:
//   { type: 'apm-player-hello' }            page loaded, waiting for init
//   { type: 'apm-player-size', height }     content height (the app sizes the frame)
//   { type: 'apm-player-alive' }            heartbeat, every second
import React, { useEffect, useState } from 'react'
import ReactDOM from 'react-dom/client'
import { ChakraProvider } from '@chakra-ui/react'
import theme from './theme.js'
import MediaPlayer from './components/MediaPlayer.jsx'
import ErrorBoundary from './components/ErrorBoundary.jsx'
import { checkPreviousDrmCrash } from './utils/media.js'

// a DRM start that crashed this player last time is blocked from now on
checkPreviousDrmCrash()

const target = window.parent && window.parent !== window ? window.parent : null
if (!target) document.documentElement.style.overflow = document.body.style.overflow = 'auto'
const post = (msg) => { try { (target || window).postMessage(msg, '*') } catch { /* ignore */ } }

function PlayerPage() {
  const [props, setProps] = useState(null)
  useEffect(() => {
    const onMsg = (e) => {
      if (e.source !== window.parent && e.source !== window) return
      if (e.data?.type === 'apm-player-init') setProps(e.data.props || null)
    }
    window.addEventListener('message', onMsg)
    post({ type: 'apm-player-hello' })
    let last = 0
    const measure = () => {
      const root = document.getElementById('root')
      const h = Math.ceil(Math.max(root.getBoundingClientRect().height, root.scrollHeight, document.body.scrollHeight))
      if (h && h !== last) { last = h; post({ type: 'apm-player-size', height: h }) }
    }
    // the heartbeat also re-checks the height, so a missed resize can never
    // leave the player's controls cut off below the frame
    const alive = setInterval(() => { post({ type: 'apm-player-alive' }); measure() }, 1000)
    const ro = new ResizeObserver(measure)
    ro.observe(document.getElementById('root'))
    const mo = new MutationObserver(() => requestAnimationFrame(measure))
    mo.observe(document.getElementById('root'), { childList: true, subtree: true })
    return () => { window.removeEventListener('message', onMsg); clearInterval(alive); ro.disconnect(); mo.disconnect() }
  }, [])
  if (!props?.url) return <div style={{ padding: 8, fontSize: 12, color: '#94a3b8' }}>Starting player…</div>
  return (
    <div style={{ padding: 2 }}>
      <ErrorBoundary name="Player" resetKey={props.url} fallback={({ error, reset }) => (
        <div style={{ padding: 10, fontSize: 12, color: '#dc2626' }}>
          ✗ The player hit an error: {String(error?.message || error)} <button onClick={reset}>Try again</button>
        </div>
      )}>
        <MediaPlayer key={props.url} {...props} />
      </ErrorBoundary>
    </div>
  )
}

ReactDOM.createRoot(document.getElementById('root')).render(
  <ChakraProvider theme={theme}><PlayerPage /></ChakraProvider>
)
