import { Box, Flex, Checkbox, Input, IconButton, Button } from '@chakra-ui/react'
import { C } from '../constants.jsx'
import { uid as makeId, getLocalFilePath } from '../utils/helpers.js'

// Multipart/form-data fields, each either plain text or a real local file --
// this is the counterpart to KeyValueEditor for the one body type where a
// field's VALUE isn't just a string: it can be an actual file picked from
// disk. Kept as its own component rather than extending KeyValueEditor,
// since threading a type toggle + file input through that shared
// component risks changing behavior for params/headers/form fields that
// have nothing to do with files at all.
//
// Electron-specific: the browser File object's usual sandboxing (no real
// filesystem path exposed) doesn't apply here -- Electron's renderer
// still attaches the actual local path to the File object it hands back
// from an <input type="file">, which is exactly what the Node.js main
// process needs to actually read the file's bytes when the request is
// sent (see App.jsx's multipart body-building for the send-side of this).
export default function MultipartEditor({ rows, onChange }) {
  // One onChange per user action. Calling update() twice in a row (e.g.
  // filePath then fileName) made the second call start from the SAME stale
  // `rows` prop and overwrite the first -- a picked file lost its filePath,
  // so the main process had nothing to read when the request was sent.
  const patch  = (id, fields) => onChange(rows.map(r => r.id === id ? { ...r, ...fields } : r))
  const update = (id, field, val) => patch(id, { [field]: val })
  const add    = () => onChange([...rows, { id: makeId(), key: '', enabled: false, type: 'text', value: '', filePath: '', fileName: '' }])
  const remove = (id) => onChange(rows.filter(r => r.id !== id))

  const pickFile = (id, fileList) => {
    const file = fileList?.[0]
    if (!file) return
    // Electron attaches the real absolute path here (not available in a
    // plain browser) -- this is what lets the main process later read the
    // file's actual bytes by path by the time the request is sent, rather
    // than needing the (much larger, IPC-unfriendly) full file contents
    // threaded through from the renderer up front.
    // file.path (Electron <32) or electronAPI.getPathForFile (Electron 32+)
    const filePath = getLocalFilePath(file)
    patch(id, {
      filePath,
      // Not running under Electron -> no real path, so the bytes can't be
      // attached later; surfaced visibly instead of looking selected-but-broken.
      fileName: filePath ? file.name : `${file.name} (unavailable outside the desktop app)`,
      postmanSrc: '',   // a manually chosen file replaces an unlinked Postman path
    })
  }

  return (
    <Box>
      {rows.map(row => (
        <Flex key={row.id} gap={1.5} mb={1.5} align="center">
          <Checkbox
            isChecked={row.enabled}
            onChange={e => update(row.id, 'enabled', e.target.checked)}
            colorScheme="brand"
            flexShrink={0}
          />
          <Input
            value={row.key}
            onChange={e => patch(row.id, e.target.value && !row.enabled ? { key: e.target.value, enabled: true } : { key: e.target.value })}
            placeholder="Field"
            flex={1}
            size="sm"
            fontFamily={C.mono}
            fontSize="12px"
            borderRadius="7px"
            borderWidth="1.5px"
            borderColor={C.border}
          />

          {/* Text/File toggle -- narrow, icon-only, doesn't compete with
              the Field/Value inputs for space */}
          <Button
            onClick={() => update(row.id, 'type', row.type === 'file' ? 'text' : 'file')}
            size="sm" flexShrink={0} minW="52px" fontSize="11px" fontWeight={700}
            borderWidth="1.5px" borderColor={row.type === 'file' ? C.pu : C.border}
            bg={row.type === 'file' ? 'rgba(124,106,247,0.08)' : '#fff'}
            color={row.type === 'file' ? C.pu : '#64748b'}
            title={row.type === 'file' ? 'Switch to text value' : 'Switch to file value'}
          >
            {row.type === 'file' ? '📎 File' : 'Text'}
          </Button>

          {row.type === 'file' ? (
            <Flex flex={2} align="center" gap={1.5} minW={0}>
              <Button
                as="label"
                size="sm" fontSize="12px" fontWeight={600} flexShrink={0}
                borderWidth="1.5px" borderColor={C.border} bg="#f8f8fc" color="#1a1a2e"
                _hover={{ bg: 'rgba(124,106,247,0.08)' }}
                cursor="pointer"
              >
                Choose File
                <input
                  type="file"
                  onChange={e => pickFile(row.id, e.target.files)}
                  style={{ display: 'none' }}
                />
              </Button>
              <Box
                fontSize="12px"
                color={row.postmanSrc && !row.filePath ? C.amber : row.fileName ? '#1a1a2e' : '#94a3b8'}
                whiteSpace="nowrap" overflow="hidden" textOverflow="ellipsis" flex={1}
                title={row.filePath || (row.postmanSrc ? `Imported from Postman: ${row.postmanSrc} -- choose the file, or use 📎 Link files on the collection` : '')}
              >
                {row.postmanSrc && !row.filePath ? '⚠ ' : ''}{row.fileName || 'No file chosen'}
              </Box>
            </Flex>
          ) : (
            <Input
              value={row.value}
              onChange={e => update(row.id, 'value', e.target.value)}
              placeholder="Value"
              flex={2}
              size="sm"
              fontFamily={C.mono}
              fontSize="12px"
              borderRadius="7px"
              borderWidth="1.5px"
              borderColor={C.border}
            />
          )}

          <IconButton
            aria-label="Remove row"
            icon={<span>✕</span>}
            onClick={() => remove(row.id)}
            size="xs"
            w="24px"
            h="24px"
            border="none"
            bg="rgba(220,38,38,0.08)"
            color={C.red}
            fontSize="12px"
            _hover={{ bg: 'rgba(220,38,38,0.15)' }}
          />
        </Flex>
      ))}
      <Button onClick={add} variant="ghost" size="xs" color="#94a3b8" fontWeight="normal" px={0} h="auto" py={1}>
        + Add row
      </Button>
    </Box>
  )
}
