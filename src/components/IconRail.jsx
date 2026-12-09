import { memo } from 'react'
import { Box, Flex, IconButton, Tooltip, Menu, MenuButton, MenuList, MenuItem, MenuDivider, Text } from '@chakra-ui/react'

// Concept A: the slim dark rail on the far left. One place for each main
// area; the old top-bar tool icons live under Tools and Settings.
//
// props:
//   items     -- [{ key, label, icon, active, onClick }]  top section
//   tools     -- [{ key, label, hint, active, onClick }]   shown in the Tools menu
//   settings  -- [{ key, label, hint, active, onClick }]   shown in the Settings menu
export default memo(IconRail)

const RAIL = { bg: '#0E1020', border: '#1F2240', idle: '#8C91B5', on: '#ffffff', onBg: 'rgba(124,106,247,0.28)', hoverBg: 'rgba(255,255,255,0.07)' }

const P = {
  collections: 'M3 7h7l2 2h9v10H3z',
  history: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 7v5l3 2',
  env: 'M8 4c-2 0-3 1-3 3v2c0 1.5-1 2-2 3 1 1 2 1.5 2 3v2c0 2 1 3 3 3M16 4c2 0 3 1 3 3v2c0 1.5 1 2 2 3-1 1-2 1.5-2 3v2c0 2-1 3-3 3',
  tools: 'M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.5-.6-.6-2.5z',
  settings: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM12 2v3M12 19v3M2 12h3M19 12h3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M4.9 19.1 7 17M17 7l2.1-2.1',
}
export const RailIcon = ({ name, size = 19 }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={P[name] || P.tools} />
  </svg>
)

const btn = (active) => ({
  w: '44px', h: '44px', minW: '44px', borderRadius: '11px', variant: 'ghost',
  color: active ? RAIL.on : RAIL.idle, bg: active ? RAIL.onBg : 'transparent',
  _hover: { color: '#fff', bg: active ? RAIL.onBg : RAIL.hoverBg }, _active: { bg: RAIL.onBg },
})

function RailMenu({ label, icon, entries }) {
  const active = entries.some(e => e.active)
  return (
    <Menu placement="right-start" isLazy gutter={10}>
      <Tooltip label={label} placement="right" hasArrow openDelay={250} fontSize="11px">
        <MenuButton as={IconButton} aria-label={label} icon={<RailIcon name={icon} />} {...btn(active)} />
      </Tooltip>
      <MenuList zIndex={600} minW="250px" py={1.5} bg="#13152A" borderColor="#23264A" boxShadow="0 18px 40px rgba(14,16,32,.35)">
        <Text px={3.5} pt={1} pb={1.5} fontSize="12px" fontWeight={700} color="#fff">{label}</Text>
        {entries.map((e, i) => e === "-" ? <MenuDivider key={`d${i}`} borderColor="#23264A" my={1} /> : (
          <MenuItem key={e.key} onClick={e.onClick} bg="transparent" color={e.active ? '#fff' : '#E7E8F3'} fontSize="13px" py={2}
            _hover={{ bg: 'rgba(124,106,247,0.22)' }} _focus={{ bg: 'rgba(124,106,247,0.22)' }}>
            <Box flex={1} fontWeight={e.active ? 700 : 500}>{e.label}</Box>
            {e.hint && <Text as="span" fontSize="11px" color="#8C91B5" ml={3}>{e.hint}</Text>}
          </MenuItem>
        ))}
      </MenuList>
    </Menu>
  )
}

function IconRail({ items = [], tools = [], settings = [], onHide }) {
  return (
    <Flex as="nav" aria-label="Main" direction="column" align="center" gap={1.5} w="58px" flexShrink={0} py={3}
      bg={RAIL.bg} borderRight={`1px solid ${RAIL.border}`}>
      {items.map(it => (
        <Tooltip key={it.key} label={it.label} placement="right" hasArrow openDelay={250} fontSize="11px">
          <IconButton aria-label={it.label} aria-pressed={!!it.active} icon={<RailIcon name={it.icon} />} onClick={it.onClick} {...btn(it.active)} />
        </Tooltip>
      ))}
      {tools.length > 0 && <RailMenu label="Tools" icon="tools" entries={tools} />}
      <Box flex={1} />
      {settings.length > 0 && <RailMenu label="Settings" icon="settings" entries={settings} />}
      {onHide && (
        <Tooltip label="Hide icon bar (Ctrl+Shift+B)" placement="right" hasArrow openDelay={250} fontSize="11px">
          <IconButton aria-label="Hide icon bar" onClick={onHide} {...btn(false)} h="32px" mt={1}
            icon={<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="m18 6-6 6 6 6M11 6l-6 6 6 6" /></svg>} />
        </Tooltip>
      )}
    </Flex>
  )
}
