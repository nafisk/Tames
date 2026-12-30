import {fixedExitKeys, gbaBindings} from '../../contracts/bindings.mjs'
import {chord, menuCommand, padBindings, padNavigation} from './bindings.mjs'

const defaultButtons = Object.freeze(Object.keys(gbaBindings))

// The stack belongs to the controller, never the renderer. A paint token
// identifies the controls that were actually visible when input arrived.
const scroll = new Set(['up', 'down', 'pageup', 'pagedown'])
// Kitty also reports the modifier itself before a chord, such as leftctrl before Ctrl+D.
const modifier = /^(?:(?:left|right)?(?:shift|ctrl|control|alt|meta|super|hyper)|iso_level[35]_shift)$/

export function inputFocus(router = {}) {
  const stack = [router.owner ?? 'play'], held = new Map()
  let source = router.source ?? 'legacy', wake = router.wake ?? false, paneFocus
  let epoch = 1, inputEpoch = 1, painted = 0, tiny = false, failed = false, accepts = true
  let device = 0, sequence = 0, buttons, armed = false
  let interruptedDepth, acknowledged, exiting = false
  let direction, repeatTimer
  const current = () => failed && stack.length===interruptedDepth ? 'recovery' : stack.at(-1)
  const playing = () => stack[0] === 'play'
  if (playing() && router.paused) stack.push('pause')
  const paused = () => playing() && stack[1] === 'pause'
  const canDetach = () => router.emergencyDetach !== false && paneFocus !== false &&
    playing() && !failed && !exiting &&
    (current() === 'play' || (tiny && current() === 'pause'))
  const visible = () => paneFocus !== false && !tiny && painted === epoch
  const status = () => ({epoch, inputEpoch, owner: current(), visible: visible(), paused: paused(), wake,
    paneFocus, focused: paneFocus !== false, tiny, failed})
  // A release can overtake a queued press or repeat, even a second press
  // of the same direction. Only the current command can arm the next step.
  const holding = command => !!direction && direction === command
  function stopRepeat() {
    if (!direction) return
    clearTimeout(repeatTimer)
    repeatTimer = direction = undefined
  }
  function repeat(command, page, send) {
    if (!holding(command) || repeatTimer !== undefined) return
    const {name} = command.key
    if ((name === 'left' || name === 'right') && page.screen !== 'console') return
    const model = page.model
    if ('consequence' in model || ['add-confirm', 'mismatch'].includes(page.screen)) return
    if (command.owner === 'field' && !model.listing && !['library', 'pause'].includes(page.screen)) return
    if (!Number.isInteger(model.selected)) return
    const last = (model.total ?? model.items.length) - 1
    const backward = name === 'left' || name === 'up'
    if (backward ? model.selected <= 0 : model.selected >= last) return
    repeatTimer = setTimeout(() => {
      repeatTimer = undefined
      if (!visible() || !accepts || !armed || !holding(command)) return
      direction = {...command, repeated:true}
      send(direction)
    }, command.repeated ? 90 : 280)
  }
  function interrupt() {
    stopRepeat()
    inputEpoch = ++epoch
    if (buttons?.size) armed = false
    for (const entry of held.values()) entry.blocked = true
    return epoch
  }
  // Pane state and held keys span games. A new runner supplies its own
  // pause reasons, while a screen change within a game keeps them.
  function replace(next) {
    const sameGame = next.session === undefined || next.session === router.session
    const manual = next.paused || (sameGame && paused())
    router = next
    stack.splice(0, stack.length, next.owner ?? 'play')
    if (playing() && manual) stack.push('pause')
    interruptedDepth = undefined
    failed = exiting = false
    wake = playing() && ((sameGame && wake) || !!next.wake || tiny || paneFocus === false)
    return interrupt()
  }
  function beginPaint(keep = false) {
    // Live pad and carousel updates keep the same controls active between frames.
    const live = (keep || current()==='pad') && visible() && accepts
    ++epoch
    if (live) painted=epoch
    else inputEpoch=epoch
    return epoch
  }
  function presented(token, allow = true) {
    if (token !== epoch || token === acknowledged || tiny || paneFocus === false) return false
    acknowledged = token
    painted = token
    if (!allow) stopRepeat()
    accepts = allow
    return true
  }
  function push(name) { stack.push(name); return interrupt() }
  // A new page replaces the previous menu. Keep the same held keys and
  // wake latch through every screen change, including nested decisions.
  function show(name) {
    if (failed) {
      stack.length=interruptedDepth
      if (name!=='recovery') stack.push(name)
    } else if (playing()) {
      stack.length=1
      if (name!=='play') stack.push('pause')
      if (!['play','pause'].includes(name)) stack.push(name)
    } else stack.splice(0,stack.length,name)
    return interrupt()
  }
  function back() {
    if (stack.length > (interruptedDepth ?? 1)) stack.pop()
    return interrupt()
  }
  function failure(value) {
    if (failed !== value) {
      if (value) {
        exiting = false
        interruptedDepth=stack.length
        // The runner adds wake on saveFailed, including a failed switch
        // with no blur. Consume even an unbound key after closing Pause.
        if (playing()) wake=true
      }
      else { stack.length=interruptedDepth; interruptedDepth=undefined }
      failed=value
      interrupt()
    }
    return epoch
  }
  function keyboard(next, at) {
    if (source === next) return
    source = next
    if (next === 'legacy') for (const entry of held.values()) {
      entry.source = 'legacy'
      entry.until = at + 150
    }
    interrupt()
  }
  function terminal(event) {
    if (event.type === 'focus') {
      if (paneFocus === event.focused) return
      const initial = paneFocus === undefined && event.focused
      paneFocus = event.focused
      if (!paneFocus && playing()) wake = true
      if (!initial) interrupt()
      return {type: 'event', data: {type: paneFocus ? 'focus' : 'blur'}}
    }
    const {columns, rows} = event
    tiny = columns < 12 || rows < 5
    if (tiny && playing()) wake = true
    interrupt()
    return {type: 'event', data: {type: 'resize', columns, rows}}
  }
  function cancel(owner, fromPad = false) {
    if (owner==='editor' || failed && stack.length===interruptedDepth) return {type:'cancel', owner}
    // A queued pad cancel can expire before the page handles it. Keep its
    // owner until show() commits the destination. Pause itself sends Back directly.
    if (stack.length > 1 && fromPad && owner !== 'pause') interrupt()
    else if (stack.length > 1) back()
    else if (owner === 'pad') interrupt()
    if (owner === 'pause' && current() === 'play') return {type:'event', data:{type:'back'}}
    return {type:'cancel', owner}
  }

  // The helper sends changes only. Remember the full snapshot even while
  // unfocused so a held button cannot become a fresh press on focus-in.
  function gamepad(snapshot) {
    const {device:id, sequence:next, held:sample} = snapshot
    if (next <= sequence) return []
    if (buttons ? id !== device : id <= device || !sample) return []
    const previous = buttons
    device = id
    sequence = next
    if (!sample) {
      buttons = undefined
      armed = false
      if (current() === 'play' && !exiting) {
        push('pause')
        return [{type:'event', data:{type:'menu'}}]
      }
      interrupt()
      return [{type:'disconnect'}]
    }
    buttons = new Set(sample)
    if (direction && (buttons.size !== 1 || !buttons.has(direction.key.name))) stopRepeat()
    const ready = armed && paneFocus === true && visible() && accepts && !exiting
    if (!buttons.size) armed = true
    else if (!ready) armed = false
    if (!ready) return []

    const owner = current()
    const pressed = [...buttons].filter(name => !previous.has(name))
    const released = [...previous].filter(name => !buttons.has(name))
    if (owner === 'pad') {
      if (pressed.includes('east')) return [cancel(owner, true)]
      const test = name => ({type:'pad', owner, button:name, action:padBindings[name], down:buttons.has(name)})
      return [...released, ...pressed].map(test)
    }
    if (owner !== 'play') {
      // A chord must not activate the row that Back has just highlighted.
      if (pressed.includes('east')) {
        armed = false
        const command = cancel(owner, true)
        if (owner === 'menu') command.button = 'east'
        return [command]
      }
      if (owner==='editor') {
        const action=buttons.size===1 && menuCommand(['select','left','right','up','down'],null,pressed[0])
        return action ? [{type:'grid',owner,action}] : []
      }
      if (buttons.size === 1 && ['menu','field','pause'].includes(owner) && menuCommand(['search'],null,pressed[0]))
        return [{type:'search',owner}]
      if (buttons.size === 1 && ['menu','field'].includes(owner) && menuCommand(['actions'],null,pressed[0]))
        return [{type:'actions',owner}]
      const name = pressed.map(button => padNavigation[button]).find(Boolean)
      if (!name || owner === 'capture') return []
      const command = {type:'ui', owner, key:{name}, repeated:false}
      if (buttons.size === 1 && ['up','down','left','right'].includes(name) &&
          ['menu','pause','recovery','field'].includes(owner)) direction = command
      return [command]
    }
    const edge = (action, down) => ({type:'key', data:{action, down, repeated:false, source:'pad'}})
    const pause = pressed.some(name => padBindings[name] === 'menu')
    const supported = router.profile?.buttons ?? defaultButtons
    const actions = names => names.map(name => padBindings[name]).filter(action =>
      action === 'fastForward' ? router.profile?.speeds?.includes(4) : supported.includes(action))
    const down = actions(pressed)
    if (wake) {
      if (!pause && !down.length) return []
      wake = armed = false
      return [edge('wake', true)]
    }
    if (pause) {
      push('pause')
      return [edge('menu', true)]
    }
    return [...actions(released).map(action => edge(action, false)), ...down.map(action => edge(action, true))]
  }

  function route(event, at, carousel = false) {
    if (event.type === 'focus' || event.type === 'resize') return terminal(event)
    const owner = current()
    if (event.type === 'paste' || event.type === 'text') {
      stopRepeat()
      if (visible() && accepts && (owner === 'field' || owner === 'editor')) return {type:event.type, owner, text:event.text}
      return
    }
    if (event.type !== 'key') return
    const {key} = event
    const id = key.name
    if (!id || modifier.test(id)) return
    for (const [name, entry] of held) if (entry.until <= at) held.delete(name)
    // A recent D must not swallow Ctrl+D on repeat-only terminals. Keep
    // other holds keyed by name across modifier changes and confirmations.
    const token = source === 'legacy' && fixedExitKeys.includes(chord(key)) ? 'detach' : id
    const previous = held.get(token), down = key.eventType !== 'release'
    const repeated = down && (!!previous || !!key.repeated || key.eventType === 'repeat')
    const entry = previous ?? {action: router.resolve?.(key), source}
    // Legacy repeats can extend an existing hold. A repeat by itself can
    // never be the first key seen by a newly focused control.
    if (!previous && (!down || repeated)) return
    if (down) {
      entry.until = entry.source === 'legacy' ? at + 150 : Infinity
      held.set(token, entry)
    } else held.delete(token)
    if (entry.blocked || exiting) return
    if (down) stopRepeat()
    const {action} = entry
    const send = action => ({type: 'key', data: {action, down, repeated, source: entry.source}})
    if (!visible()) {
      entry.blocked = true
      // A redraw can still be awaiting its receipt when the new picture
      // is already visible. Detach remains safe even on a stalled view.
      if (canDetach() && down && !repeated && action === 'detach' && fixedExitKeys.includes(chord(key))) {
        exiting = true
        return send(action)
      }
      return
    }
    if (!accepts && (id !== 'escape' || owner === 'play')) return
    if (owner !== 'play') {
      if (owner === 'pad' && id !== 'escape') {
        if (!repeated || entry.source==='legacy') return {type: 'pad', owner, key, down, action, repeated}
        return
      }
      // Without release reporting, two fast letters and a held letter
      // look identical. Both are edits. Never repeat a dialog action.
      const edit = (owner==='field' || owner==='editor') && !key.ctrl && !key.meta &&
        !['return','enter','escape','tab'].includes(id)
      const navigate = scroll.has(id) || (carousel && (id==='left' || id==='right'))
      if (!down || (repeated && !edit && (!navigate || !['pause', 'menu', 'recovery'].includes(owner)))) return
      if (id === 'escape' && !key.ctrl && !key.shift && !key.meta) return cancel(owner)
      return {type: 'ui', owner, key, repeated}
    }
    if (action === 'menu' || action === 'detach') {
      if (!down || repeated) return
      if (action === 'menu') push('pause')
      else {
        if (router.emergencyDetach !== false) exiting = true
        interrupt()
      }
      return send(action)
    }
    if (wake) {
      if (!down || repeated) return
      wake = false
      entry.blocked = true
      return send('wake')
    }
    if (!action) return
    if (repeated && (entry.source !== 'legacy' || !entry.hold)) return
    entry.hold = action === 'fastForward' || (router.profile?.buttons ?? defaultButtons).includes(action)
    return send(action)
  }
  function resume() {
    const search = current()==='field' && stack.length===3 && stack[1]==='pause'
    if (!visible() || !accepts || (!search && current() !== 'pause') || !playing()) return
    // Resume is authorized by the visible action, including a filtered
    // result. Dismiss both layers under a single input quarantine.
    if (search) stack.pop()
    wake = false
    back()
    return {type: 'event', data: {type: 'resume'}}
  }
  return Object.freeze({status, presented, beginPaint, interrupt, replace, push, show, back, failure, keyboard, route, gamepad, resume, canDetach,
    repeat, holding, stopRepeat, cancelExit() { exiting = false }})
}
