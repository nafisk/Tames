import {StringDecoder} from 'node:string_decoder'
import {parseKeypress} from '@opentui/core'

const esc = '\x1b'
const pasteEnd = esc + '[201~'

// Frame controls before asking OpenTUI to decode one complete keystroke.
// The renderer must never see a user's key or a pasted string as a reply.
export function terminalInput(emit, {escapeMs = 35, partialMs = 350, maxPaste = 65536, literalText} = {}) {
  let decoder = new StringDecoder('utf8')
  let mode = '', sequence = '', overflow = false, timer, end = '', mouse = 0
  function reset() {
    clearTimeout(timer)
    mode = sequence = end = ''
    overflow = false
    mouse = 0
  }
  function key(raw) {
    const parsed = parseKeypress(raw, {useKittyKeyboard: true})
    if (parsed) {
      // OpenTUI 0.9 represents a repeat as a press with repeated=true.
      if (parsed.repeated) parsed.eventType = 'repeat'
      emit({type: 'key', key: parsed})
    }
  }
  function finish() {
    const raw = sequence, dropped = overflow, kind = mode
    reset()
    if (dropped) return
    if (kind === 'paste') return emit({type: 'paste', text: raw})
    if (kind === 'csi') {
      const fields = raw.slice(2)
      if (fields === '200~') { mode = 'paste'; return }
      if (fields === '201~') return
      if (fields === 'I' || fields === 'O') return emit({type: 'focus', focused: fields === 'I'})
      if (fields === 'M') { mouse = 3; return }
      if (/^<.*[Mm]$/.test(fields)) return
      // CPR can look like modified F3. While framing terminal traffic,
      // never hand a cursor report to a binding.
      if (/^[?>=]|^\d+;\d+R$|[cnt]$/.test(fields)) return emit({type: 'reply', raw})
    }
    if (kind === 'string' || kind === 'osc') return emit({type: 'reply', raw})
    key(raw)
  }
  function append(char, limit = 8192) {
    if (overflow) return
    sequence += char
    if (sequence.length > limit) {
      overflow = true
      sequence = ''
    }
  }
  function take(char) {
    if (mouse) { mouse--; return }
    if (mode === 'paste') {
      end += char
      while (!pasteEnd.startsWith(end)) {
        append(end[0], maxPaste)
        end = end.slice(1)
      }
      if (end === pasteEnd) finish()
      return
    }
    if (mode === 'string' || mode === 'osc') {
      append(char)
      if ((char === '\\' && end === esc) || (mode === 'osc' && char === '\x07')) finish()
      else end = char
      return
    }
    if (mode === 'esc' && char === esc) finish()
    if (char === esc) {
      reset()
      mode = 'esc'
      sequence = esc
      timer = setTimeout(finish, escapeMs)
    } else if (mode === 'esc') {
      clearTimeout(timer)
      append(char)
      if (char === '[') mode = 'csi'
      else if (char === 'O') mode = 'ss3'
      else if (char === ']') mode = 'osc'
      else if ('P_^X'.includes(char)) mode = 'string'
      else finish()
    } else if (mode === 'csi' || mode === 'ss3') {
      append(char)
      if (char >= '@' && char <= '~') finish()
    } else key(char)
  }
  return {
    push(bytes) {
      // A terminal can send a dropped path as plain text, without paste
      // markers or key releases. Keep its line ending out of the key stream.
      const decoded = decoder.write(bytes), literal = literalText?.()
      if (!mode && !mouse && literal && decoded !== '\r' && /^[\r\n]+$/.test(decoded)) return
      let text = '', pasted = false
      for (const char of decoded) {
        if (!mode && !mouse && literal) {
          if (char === '\r' || char === '\n') {
            if (pasted && !text) continue
            if (text || char === '\n') { text += char; continue }
          } else if (!/\p{Cc}/u.test(char)) {
            text += char
            continue
          }
        }
        if (text) { emit({type:'text',text}); text = '' }
        const paste = mode === 'paste'
        take(char)
        pasted = paste && !mode
      }
      if (text) emit({type:'text',text})
      // A dropped string terminator must not eat every future key. Never
      // treat the tail of a slow paste as a fresh set of commands.
      if (mode !== 'esc') {
        clearTimeout(timer)
        if (mouse || (mode && mode !== 'paste')) timer = setTimeout(reset, partialMs)
      }
    },
    flushEscape() { if (mode === 'esc') finish() },
    reset() { reset(); decoder = new StringDecoder('utf8') }
  }
}
