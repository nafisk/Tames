import {carouselStride} from '../layouts/consoles.mjs'
import {homeArt} from '../home-art.mjs'

// The installed v1 picker predates the registered player.
const legacy = new Map([
  ['gba',{label:'Game Boy Advance'}], ['gbc',{label:'Game Boy Color',status:'planned'}],
  ['gb',{label:'Game Boy',status:'planned'}]
])

const TAP_MS = 215
const REPEAT_MS = 122
const BUMP_MS = 90
const FRAME_MS = 16

const clamp = (n, low, high) => Math.max(low, Math.min(high, n))

export function consoleMenu({
  selectedSystem, back = 'home', pane, gbaCount, profiles,
  changed, reducedMotion = false, now = () => performance.now()
} = {}) {
  const available = profiles ?? legacy
  const items = Array.from(available, ([id,{label, status = 'ready', count = gbaCount, repair}]) => {
    const games = count + (count === 1 ? ' game' : ' games')
    const planned = status === 'planned'
    const action = planned ? 'Coming soon' : !profiles ? games :
      status === 'ready' ? 'Ready · ' + games :
      status === 'missing' ? 'Core not installed' : 'Core incompatible'
    return {id,label:label ?? id.toUpperCase(),art:Object.hasOwn(homeArt,id) ? id : undefined,
      disabled:planned || !!repair && !count,action}
  })
  const first = items.findIndex(item => !item.disabled && !available.get(item.id).repair)
  let index = items.findIndex(item => item.id === selectedSystem)
  if (index < 0) index = Math.max(0,first)
  const initial = items[index]?.disabled || available.get(items[index]?.id)?.repair
    ? items[first]?.id : items[index]?.id
  let notice = '', top = 0
  // Let layout() decide graphical deck vs stacked fallback from live dimensions.
  const hasGraphics = ['kitty', 'sixel'].includes(pane?.protocol)
  const maxTop = Math.max(0, items.length - 3)
  const topOf = i => clamp(i - 1, 0, maxTop)

  let offset = topOf(index)
  let slot = index - offset
  let bump = 0
  let motion = null
  let timer = null
  let closed = false
  let lastWide = hasGraphics
  let lastCols = null
  let lastRows = null
  let lastFrameKey = null

  const visibleCount = Math.max(1, Math.min(3, items.length))
  const canAnimate = () => Boolean(profiles && changed && lastWide && !reducedMotion)

  function frameKey() {
    const cols = lastCols ?? pane?.state?.columns ?? pane?.columns ?? 100
    const rows = lastRows ?? pane?.state?.rows ?? pane?.rows ?? 24
    const strideX = carouselStride(cols, rows, pane?.protocol ?? 'blocks', visibleCount)
    const bumpCells = Math.round(bump * 2)
    const shift = Math.round(offset * strideX) - bumpCells
    const mark = Math.round(slot * strideX) + bumpCells
    const display = clamp(Math.round(offset + slot), 0, items.length - 1)
    const leftArrow = offset > 1e-3 ? 1 : 0
    const rightArrow = offset < maxTop - 1e-3 ? 1 : 0
    return `${shift}:${mark}:${display}:${leftArrow}:${rightArrow}`
  }

  function cancelTimer() {
    if (timer === null) return
    clearTimeout(timer)
    timer = null
  }

  function settle() {
    cancelTimer()
    motion = null
    offset = topOf(index)
    slot = index - offset
    bump = 0
    lastFrameKey = frameKey()
  }

  function sample(at = now()) {
    if (!motion) return
    const elapsed = Math.max(0, at - motion.start)
    const u = Math.min(1, elapsed / motion.duration)
    if (motion.kind === 'bump') {
      bump = u >= 1 ? 0 : motion.dir * Math.sin(Math.PI * (0.25 + 0.75 * u))
      if (u >= 1) {
        motion = null
        cancelTimer()
      }
      return
    }
    const ease = 1 - (1 - u) ** 3
    offset = motion.fromOffset + (motion.toOffset - motion.fromOffset) * ease
    slot = motion.fromSlot + (motion.toSlot - motion.fromSlot) * ease
    if (u >= 1) {
      offset = motion.toOffset
      slot = motion.toSlot
      motion = null
      cancelTimer()
    }
  }

  function scheduleNext() {
    cancelTimer()
    if (closed || !motion || !changed) return
    const remaining = Math.max(1, motion.start + motion.duration - now())
    timer = setTimeout(tick, Math.min(FRAME_MS, remaining))
  }

  function tick() {
    timer = null
    if (closed) return
    sample(now())
    const key = frameKey()
    if (motion) scheduleNext()
    if (key !== lastFrameKey) {
      lastFrameKey = key
      changed?.()
    }
  }

  function startBump(dir) {
    const at = now()
    notice = ''
    offset = topOf(index)
    slot = index - offset
    motion = {kind: 'bump', dir, start: at, duration: BUMP_MS}
    sample(at)
    lastFrameKey = frameKey()
    scheduleNext()
    return {kind: 'paint'}
  }

  function moveTo(next, repeated) {
    const at = now()
    sample(at)
    const distance = Math.abs(next - index)
    index = next
    notice = ''
    bump = 0
    const toOffset = topOf(index)
    const toSlot = index - toOffset
    const animate = Boolean(
      canAnimate() && distance <= 2 &&
      (Math.abs(offset - toOffset) > 1e-4 || Math.abs(slot - toSlot) > 1e-4)
    )
    if (!animate) {
      settle()
      return {kind: 'paint'}
    }
    motion = {
      kind: 'slide',
      fromOffset: offset,
      toOffset,
      fromSlot: slot,
      toSlot,
      start: at,
      duration: repeated ? REPEAT_MS : TAP_MS
    }
    lastFrameKey = frameKey()
    scheduleNext()
    return {kind: 'paint'}
  }

  function close() {
    closed = true
    settle()
  }

  function handle(command) {
    if (!command) return
    if (command.type === 'cancel') {
      close()
      return {kind:back}
    }
    if (command.type !== 'ui') return
    const {name, ctrl, meta} = command.key
    if (ctrl || meta || !items.length) return
    const last = items.length - 1
    const move = {left:index-1,up:index-1,right:index+1,down:index+1,home:0,end:last}
    if (Object.hasOwn(move,name)) {
      const target = move[name]
      const next = profiles ? Math.max(0,Math.min(last,target)) : (target+items.length) % items.length
      if (profiles && index === next) {
        const edge = target < 0 ? -1 : target > last ? 1 : 0
        if (items.length > 1 && edge && !command.repeated && canAnimate() && (!motion || motion.kind === 'bump')) {
          return startBump(edge)
        }
        if (!notice) return
        notice = ''
        return {kind:'paint'}
      }
      return moveTo(next, Boolean(command.repeated))
    }
    if (command.repeated) return
    if (name === 'return') {
      settle()
      const current = items[index]
      if (current.disabled) {
        notice = available.get(current.id)?.repair ?? (profiles
          ? current.label + ' is coming soon. Choose another console.'
          : current.label + ' is coming soon. Choose Game Boy Advance.')
        return {kind:'paint'}
      }
      close()
      return {kind:'library', system:current.id}
    }
  }

  return {
    screen: 'console',
    // Only expose playable console IDs so navigation never remembers an unplayable console.
    get selectedSystem() {
      const current = items[index]
      return current?.disabled || available.get(current?.id)?.repair ? initial : current?.id
    },
    get animating() { sample(); return Boolean(motion) },
    handle,
    clear() { settle() },
    close,
    painted(result) {
      if (!result?.visible) return
      if (!profiles) return
      const resized = lastCols !== null && (result.columns !== lastCols || result.rows !== lastRows)
      lastCols = result.columns
      lastRows = result.rows
      lastWide = Boolean(result.wide && result.accepts)
      if (result.accepts && !result.wide) top = result.top
      if ((resized || !lastWide) && motion) {
        settle()
        if (!closed) changed?.()
      }
    },
    get model() {
      sample()
      return {
        mode: 'deck',
        catalog: !!profiles,
        ...(profiles && {
          top,
          kickerRight: Math.min(index+1,items.length)+' / '+items.length,
          carousel: {offset, slot, ...(bump && {bump}), animating: Boolean(motion)}
        }),
        title: 'Select console',
        items,
        selected: index,
        notice: notice || available.get(items[index]?.id)?.repair || undefined,
        aside: profiles ? {art:'deck', protocol:pane?.protocol ?? 'blocks'} : hasGraphics ? {art:'deck'} : undefined,
        footer: [
          ...(items.length > 1 ? [{key:'↑ ↓', label:'Move'}] : []),
          {key:'Enter', label:'Choose'},
          {key:'Esc', label:'Back'}
        ],
        shortFooter: [{key:'Enter', label:'Choose'}, {key:'Esc', label:'Back'}],
        hint: (items.length > 1 ? '↑ ↓ Move    ' : '') + 'Enter Choose    Esc Back',
        shortHint: 'Enter Choose    Esc Back'
      }
    }
  }
}
