import { useEffect, useRef, useState } from 'react'
import { Box, Button, Flex, Text } from '@chakra-ui/react'
import { C } from '../constants.jsx'

// Hosts the ▶ player in an iframe from the apm-player:// origin. Chromium
// runs a frame from another site in a separate process, so a crash inside
// video decoding / DRM takes down only this frame -- not the whole app (that
// was the "white page, then the app reloads" you saw on encrypted streams).
//
// Before a stream is handed to the frame, the app asks the main process to
// confirm the frame really is in its own process. If it isn't, the stream is
// opened in a separate small window instead (also its own process).
export const PLAYER_SRC = 'apm-player://app/player.html'

export default function IsolatedPlayer({ url, kind, requestHeaders, manifestText }) {
  const frameRef = useRef(null)
  const [height, setHeight] = useState(320)
  const [phase, setPhase] = useState('starting')   // starting | playing | window | crashed
  const [attempt, setAttempt] = useState(0)
  const lastAlive = useRef(0)
  const props = { url, kind, requestHeaders, manifestText }
  const propsRef = useRef(props); propsRef.current = props

  useEffect(() => {
    let done = false
    setPhase('starting')
    const onMsg = async (e) => {
      const fw = frameRef.current?.contentWindow
      if (!fw || e.source !== fw) return
      const d = e.data || {}
      if (d.type === 'apm-player-alive') lastAlive.current = Date.now()
      else if (d.type === 'apm-player-size' && d.height > 0) setHeight(Math.min(d.height + 4, 2000))
      else if (d.type === 'apm-player-hello' && !done) {
        done = true
        lastAlive.current = Date.now()
        let isolated = true
        try { isolated = await window.electronAPI?.playerIsolated?.() } catch { isolated = false }
        if (isolated === false) {
          setPhase('window')
          window.electronAPI?.openPlayerWindow?.(JSON.parse(JSON.stringify(propsRef.current)))
          return
        }
        fw.postMessage({ type: 'apm-player-init', props: JSON.parse(JSON.stringify(propsRef.current)) }, '*')
        setPhase('playing')
      }
    }
    window.addEventListener('message', onMsg)
    // A crashed frame stops sending its heartbeat. Only judged while this
    // panel is on screen (a hidden page may legitimately be slowed down).
    const watch = setInterval(() => {
      const el = frameRef.current
      if (!el || document.hidden || !el.offsetParent || !lastAlive.current) return
      if (Date.now() - lastAlive.current > 5000) setPhase(p => (p === 'playing' || p === 'starting' ? 'crashed' : p))
    }, 1000)
    return () => { window.removeEventListener('message', onMsg); clearInterval(watch); lastAlive.current = 0 }
  }, [url, kind, attempt]) // eslint-disable-line react-hooks/exhaustive-deps

  // a hidden panel resumes its heartbeat clock when shown again
  useEffect(() => {
    const onVis = () => { if (!document.hidden && lastAlive.current) lastAlive.current = Date.now() }
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  if (phase === 'crashed') {
    return (
      <Box px={3} py={2.5} bg="#fef2f2" border="1px solid rgba(220,38,38,0.25)" borderRadius="6px" maxW="640px">
        <Text fontSize="12px" color={C.red} fontWeight={700}>✗ The video player crashed while playing this stream</Text>
        <Text fontSize="11.5px" color="#7f1d1d" mt={1}>
          Only the player stopped — the rest of the app is fine. This usually means the stream is encrypted (DRM) or uses a codec this desktop build can't decode.
        </Text>
        <Button mt={2} size="xs" variant="outline" borderColor="rgba(220,38,38,0.3)" color={C.red} onClick={() => setAttempt(a => a + 1)}>↻ Try again</Button>
      </Box>
    )
  }
  if (phase === 'window') {
    return (
      <Flex align="center" gap={2} px={3} py={2} bg="#fff" border={`1px solid ${C.border}`} borderRadius="6px" maxW="640px">
        <Text fontSize="12px" color="#475569">▶ Playing in a separate player window.</Text>
        <Button size="xs" variant="outline" ml="auto" onClick={() => window.electronAPI?.openPlayerWindow?.(JSON.parse(JSON.stringify(props)))}>Open again</Button>
      </Flex>
    )
  }
  return (
    <Box as="iframe" key={attempt} ref={frameRef} src={PLAYER_SRC} title="Media player"
      w="100%" h={`${height}px`} border="none" display="block" bg="transparent"
      allow="autoplay; fullscreen; picture-in-picture; encrypted-media" allowFullScreen />
  )
}
