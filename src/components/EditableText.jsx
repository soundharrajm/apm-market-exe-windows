import { useState, useEffect, useRef } from 'react'
import { Input, Text } from '@chakra-ui/react'
import { C } from '../constants.jsx'

// Text that turns into an input for renaming. Double-click (or whatever the
// parent wires to `editing`) to edit; Enter / blur saves, Escape cancels.
// Empty names are ignored so nothing ends up nameless.
//
//   value          current name
//   onSave(name)   called with the trimmed new name (only if it changed)
//   editing        optional controlled flag (e.g. start editing right after
//                  creating something); onEditingChange(bool) reports changes
//   textProps      props for the read-only <Text>
//   inputProps     props for the <Input>
export default function EditableText({
  value, onSave, editing: editingProp, onEditingChange, placeholder,
  textProps = {}, inputProps = {}, title = 'Double-click to rename', stopPropagation = true,
}) {
  const [editingState, setEditingState] = useState(false)
  const editing = editingProp ?? editingState
  const setEditing = (v) => { setEditingState(v); onEditingChange?.(v) }
  const [draft, setDraft] = useState(value || '')
  const inputRef = useRef(null)

  useEffect(() => {
    if (!editing) return
    setDraft(value || '')
    // select the whole name so typing replaces it
    requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select() })
  }, [editing]) // eslint-disable-line react-hooks/exhaustive-deps

  const commit = () => {
    const n = draft.trim()
    if (n && n !== value) onSave(n)
    setEditing(false)
  }

  if (editing) {
    return (
      <Input
        ref={inputRef}
        value={draft}
        placeholder={placeholder}
        onChange={e => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={e => {
          // keep Chakra Menu / parent shortcuts from eating keystrokes
          e.stopPropagation()
          if (e.key === 'Enter') commit()
          if (e.key === 'Escape') setEditing(false)
        }}
        onClick={e => e.stopPropagation()}
        onDoubleClick={e => e.stopPropagation()}
        size="xs" h="22px" px={1.5} flex={1} minW="60px"
        bg="rgba(124,106,247,0.08)" borderWidth="1.5px" borderColor={C.pu} borderRadius="4px"
        fontSize="12px" color="#1a1a2e"
        {...inputProps}
      />
    )
  }

  return (
    <Text
      title={title}
      onDoubleClick={e => { if (stopPropagation) e.stopPropagation(); setEditing(true) }}
      overflow="hidden" textOverflow="ellipsis" whiteSpace="nowrap"
      {...textProps}
    >
      {value || placeholder}
    </Text>
  )
}
