import {gba} from './host/profile.mjs'
import {retroPad} from './host/mgba-input.mjs'

// Keep the original player on the same bindings while the new host is isolated.
const buttons = Object.fromEntries(gba.buttons.map(name => [gba.bindings[name], retroPad([name])]))
export const normalFps = gba.fps

export function playback({fps=normalFps, start=0, now=performance.now.bind(performance), run=()=>{}}={}) {
  let frames=start, last=now(), fraction=0
  const held=new Map()
  const speed=()=>held.has('space')?4:1
  function tick() {
    const time=now()
    // Discard extended stalls (sleep, debugger stops). Split legacy key timeouts
    // at their actual expiry so a delayed tick never latches fast-forward.
    last=Math.max(last,time-150)
    while(last<time) {
      let end=time, pad=0
      for(const [name,expiry] of held) {
        if (expiry<=last) { held.delete(name); continue }
        end=Math.min(end,expiry)
        if (Object.hasOwn(buttons,name)) pad|=buttons[name]
      }
      const rate=speed()
      fraction+=(end-last)*fps*rate/1000
      const steps=Math.floor(fraction)
      if (steps>0) run(steps,pad,rate)
      fraction-=steps
      frames+=steps
      last=end
    }
    for (const [name,expiry] of held) if (expiry<=time) held.delete(name)
  }
  function key(event,down) {
    const {name,source}=event
    if(name!=='space' && !Object.hasOwn(buttons,name)) return
    tick()
    if(!down)held.delete(name)
    else if(!event.repeated || held.has(name))
      held.set(name,source==='kitty'?Infinity:now()+150)
  }
  function reset() {
    held.clear()
    last=now()
  }
  return {tick,key,reset,speed,get frames(){return frames}}
}

// Controller and runner performance clocks can have different origins.
// Translate once at receipt, retaining the order of equal timestamps.
export function inputTimeline(profile, {controllerOrigin = 0, runnerOrigin = 0,
  onApplied = () => {}} = {}) {
  const offset = controllerOrigin - runnerOrigin
  if (!Number.isFinite(offset)) throw RangeError('Invalid input clock offset.')
  const buttons = new Map(profile.buttons.map(name => [name, {held: false, queue: []}]))
  let pending = 0, last = -Infinity, sampled = -Infinity, cutoff = -Infinity, late = 0

  function clear(at) {
    for (const key of buttons.values()) {
      key.held = false
      key.queue.length = 0
    }
    pending = 0
    cutoff = last = at
    sampled = -Infinity
  }

  function post({action, at, down, repeated = false}) {
    const key = buttons.get(action)
    const time = at + offset
    if (!key || !Number.isFinite(time) || typeof down !== 'boolean')
      throw TypeError('Invalid button event.')
    if (time < cutoff) return false
    if (time < last) throw RangeError('Input arrived out of order.')
    last = time
    if (repeated || (key.queue.at(-1)?.down ?? key.held) === down) return false
    if (pending >= 4096) {
      clear(time)
      throw Error('Too many pending button edges. Controls released.')
    }
    const edge = {action, at: time, down, late: time <= sampled}
    if (edge.late) ++late
    key.queue.push(edge)
    ++pending
    return true
  }

  function sample(time, frameNumber) {
    const held = []
    for (const [name, key] of buttons) {
      const edge = key.queue[0]
      if (edge && edge.at <= time + 1e-8) {
        key.queue.shift()
        --pending
        key.held = edge.down
        onApplied({...edge, frameNumber, sampledAt: time})
      }
      if (key.held) held.push(name)
    }
    sampled = time
    return held
  }

  return {post, sample, clear, status: () => ({pending, late})}
}
