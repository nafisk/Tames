// A menu emits intents. The controller owns screen changes and I/O.
export function menu(screen, model, {back='home',select,shortcut,decorate} = {}) {
  let selected = Math.min(Math.max(0,model.selected ?? 0),Math.max(0,model.items.length-1))
  let top = 0, count = 1
  function state() {
    const item = model.items[selected]
    return {...model,selected,top,...decorate?.(item,selected)}
  }
  function painted(result) {
    if (!result.visible || !result.accepts) return
    top = result.top
    count = Math.max(1,result.count)
  }
  function handle(command) {
    if (command?.type === 'cancel') return {kind:back}
    if (command?.type !== 'ui') return
    const {name,ctrl,meta} = command.key
    if (ctrl || meta) return
    const last = model.items.length-1
    const next = {up:selected-1,down:selected+1,pageup:selected-count,pagedown:selected+count,
      home:0,end:last}
    if (last >= 0 && Object.hasOwn(next,name)) {
      selected = Math.max(0,Math.min(last,next[name]))
      return {kind:'paint'}
    }
    if (command.repeated) return
    if (name === 'return' && last >= 0) {
      const item = model.items[selected]
      if (item.disabled) return
      return select ? select(item,selected) : {kind:item.id}
    }
    return shortcut?.(command.key)
  }
  return {screen,get model() { return state() },handle,painted}
}
