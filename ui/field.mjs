const segments = new Intl.Segmenter('en',{granularity:'grapheme'})
const split = text => Array.from(segments.segment(text),value=>value.segment)

// Treat printable keyboard input and paste as literal, single-line text.
// Keep the insertion point between graphemes when deleting or moving.
export function textField(initial='',limit=16384) {
  let before=initial,after=''
  function handle(command) {
    function insert(text) {
      if (!text || !text.isWellFormed() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(text) ||
          before.length+after.length+text.length>limit) return false
      before += text
      return true
    }
    if (command?.type === 'paste') return insert(command.text.replace(/\r?\n$/u,''))
    if (command?.type !== 'ui') return
    const key = command.key
    if (key.ctrl && key.name==='u') { before=after=''; return true }
    if (key.ctrl || key.meta || key.super || key.hyper) return
    switch (key.name) {
      case 'home': after=before+after; before=''; break
      case 'end': before+=after; after=''; break
      case 'left':
      case 'backspace': {
        const last = split(before).at(-1)
        if (last) {
          before=before.slice(0,-last.length)
          if (key.name==='left') after=last+after
        }
        break
      }
      case 'right':
      case 'delete': {
        const first=split(after)[0]
        if (first) {
          after=after.slice(first.length)
          if (key.name==='right') before+=first
        }
        break
      }
      default: {
        const value=key.sequence ?? (key.name==='space'?' ':key.name)
        if (value && split(value).length===1) return insert(value)
        return
      }
    }
    return true
  }
  return {handle,get value(){return before+after},get cursor(){return {before,after}}}
}
