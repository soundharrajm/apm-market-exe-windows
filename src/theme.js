import { extendTheme } from '@chakra-ui/react'
import { C } from './constants.jsx'

// A rough 50-900 scale built around C.pu (#7c6af7) so Chakra components
// that expect a colorScheme (Button colorScheme="brand", Badge, Spinner,
// etc.) render in the app's existing purple rather than Chakra's default
// blue. This does NOT replace constants.jsx -- C/MC/SC are still imported
// directly wherever a component needs an exact hex (per-method colors,
// status colors, the green/red semantic colors), since those are
// one-off contextual values rather than a simple brand scale. This scale
// exists specifically for the handful of places using a Chakra
// colorScheme prop.
const brand = {
  50:  '#f2effe',
  100: '#e3ddfc',
  200: '#c7bbf9',
  300: '#ab99f6',
  400: '#8f77f2',
  500: C.pu,      // #7c6af7 -- exact match to the app's existing primary
  600: C.pu2,     // #6055e0 -- exact match to the existing hover/active shade
  700: '#4c3fc4',
  800: '#3830a3',
  900: '#252082',
}

const theme = extendTheme({
  colors: { brand },
  fonts: {
    heading: "'Inter','Space Grotesk',sans-serif",
    body: "'Inter','Space Grotesk',sans-serif",
    mono: C.mono,
  },
  styles: {
    global: {
      // Matches the reset/scrollbar styling previously injected via a
      // <style> tag directly in App.jsx -- kept as global styles here so
      // it applies exactly once, at the theme level, instead of being
      // re-injected by whichever component happens to render it.
      '*': { boxSizing: 'border-box' },
      'input, textarea, select': { colorScheme: 'light' },
      '::-webkit-scrollbar': { width: '5px', height: '5px' },
      '::-webkit-scrollbar-track': { background: 'transparent' },
      '::-webkit-scrollbar-thumb': { background: 'rgba(0,0,0,0.1)', borderRadius: '3px' },
      body: { background: C.bg, color: C.text },
    },
  },
  config: {
    initialColorMode: 'light',
    useSystemColorMode: false,
  },
})

export default theme
