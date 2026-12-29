const segments = new Intl.Segmenter('en',{granularity:'grapheme'})
const split = text => Array.from(segments.segment(text),value=>value.segment)

// Treat printable keyboard input and paste as literal, single-line text.
// Keep the insertion point between graphemes when deleting or moving.
export function textField(initial='',limit=16384,tail='') {
  let before=initial,after=tail
  function insert(text) {
    if (!text || !text.isWellFormed() || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(text) ||
        before.length+after.length+text.length>limit) return false
    before += text
    return true
  }
  function clear() { before=after=''; return true }
  function erase(move = false) {
    const last = split(before).at(-1)
    if (last) {
      before=before.slice(0,-last.length)
      if (move) after=last+after
    }
    return true
  }
  function handle(command) {
    if (command?.type === 'paste') return insert(command.text.replace(/\r?\n$/u,''))
    if (command?.type !== 'ui') return
    const key = command.key
    if (key.ctrl && key.name==='u') return clear()
    if (key.ctrl || key.meta || key.super || key.hyper) return
    switch (key.name) {
      case 'home': after=before+after; before=''; break
      case 'end': before+=after; after=''; break
      case 'left': return erase(true)
      case 'backspace': return erase()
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
  function edit(title,done) {
    const draft = textField(before,limit,after)
    return controllerEditor(title,draft,() => {
      before=draft.cursor.before
      after=draft.cursor.after
      return done?.(field)
    })
  }
  const field = {handle,insert,clear,erase,edit,get value(){return before+after},get cursor(){return {before,after}}}
  return field
}

const characters = ['abcdefgh','ijklmnop','qrstuvwx','yz012345','6789./-_','~:()[]@+']
const paint = {kind:'paint'}

// The draft belongs to this editor. Only Done publishes the two cursor halves.
// A separate press on the restored page is required to submit anything.
function controllerEditor(title,draft,done) {
  let row=0, column=0, upper=false, warning, finished=false
  const grid = () => [
    ...characters.map(line => [...(upper ? line.toUpperCase() : line)]),
    [upper ? 'abc' : 'ABC','Space','Delete'], ['Done','Clear','Cancel']
  ]
  function finish(accept) {
    finished=true
    return {kind:'end-edit',result:accept ? done() : undefined}
  }
  function handle(command) {
    if (!command || finished) return
    if (command.type==='cancel') return finish(false)
    let edited
    if (command.type==='grid') {
      if (command.repeated) return
      const rows=grid(), keys=rows[row]
      switch (command.action) {
        case 'left': column=(column+keys.length-1)%keys.length; return paint
        case 'right': column=(column+1)%keys.length; return paint
        case 'up':
        case 'down':
          row=(row+(command.action==='up' ? rows.length-1 : 1))%rows.length
          column=Math.round(column*(rows[row].length-1)/(keys.length-1))
          return paint
        case 'select': {
          const key=keys[column]
          if (key==='Done' || key==='Cancel') return finish(key==='Done')
          if (key==='ABC' || key==='abc') { upper=!upper; return paint }
          edited=key==='Delete' ? draft.erase() : key==='Clear' ? draft.clear()
            : draft.insert(key==='Space' ? ' ' : key)
          break
        }
        default: return
      }
    } else if (command.type==='ui' && command.key.name==='return') {
      if (!command.repeated && !command.key.ctrl && !command.key.meta) return finish(true)
      return
    } else edited=draft.handle(command)
    if (edited===undefined) return
    warning=edited ? undefined : 'Invalid or too long'
    return paint
  }
  return {screen:'editor',owner:'editor',handle,get model() {
    return {mode:'editor',title,field:draft.cursor,items:[],grid:grid(),row,column,warning}
  }}
}
