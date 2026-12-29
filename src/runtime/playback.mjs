import {gba} from '../systems/profile.mjs'
import {retroPad} from '../systems/mgba/mgba-input.mjs'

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
  onApplied = () => {}, speedMode = 'hold'} = {}) {
  const offset = controllerOrigin - runnerOrigin
  if (!Number.isFinite(offset) || !['hold', 'toggle'].includes(speedMode))
    throw RangeError('Invalid input clock or speed mode.')
  const buttons = new Map(profile.buttons.map(name => [name, {held: false, keyboard: false, pad: false, queue: []}]))
  const expires = new Map()
  const speeds = []
  const speedKey = {keyboard: false, pad: false}
  let fast = false
  let pending = 0, last = -Infinity, sampled = -Infinity, cutoff = -Infinity, late = 0

  function clear(at, controllerAt) {
    for (const key of buttons.values()) {
      key.held = key.keyboard = key.pad = false
      key.queue.length = 0
    }
    pending = 0
    expires.clear()
    speeds.length = 0
    speedKey.keyboard = speedKey.pad = fast = false
    // IPC can deliver a wake key and the subsequent tap together. Drop
    // only input that predates the controller's interruption boundary.
    cutoff = last = Number.isFinite(controllerAt) ? controllerAt + offset : at
    sampled = -Infinity
  }

  function transition(action, time, down, repeated, source) {
    const key = buttons.get(action) ?? speedKey
    const pad = source === 'pad'
    const owner = pad ? 'pad' : 'keyboard'
    const wasDown = key[owner]
    if (repeated && (!wasDown || !down)) return false
    if (!pad) {
      if (source !== 'kitty' && down) expires.set(action, time + 150)
      else expires.delete(action)
    }
    if (wasDown === down) return false
    // Overlapping holds form one press, including Space and RT in toggle mode.
    key[owner] = down
    if (key[pad ? 'keyboard' : 'pad']) return false
    if (pending + speeds.length >= 4096) {
      clear(time)
      throw Error('Too many pending button edges. Controls released.')
    }
    if (key === speedKey) {
      if (speedMode === 'toggle' && !down) return false
      fast = speedMode === 'toggle' ? !fast : down
      speeds.push({at: time, rate: fast ? 4 : 1})
      return true
    }
    const edge = {action, at: time, down, late: time <= sampled}
    if (edge.late) ++late
    key.queue.push(edge)
    ++pending
    return true
  }

  function expire(time) {
    for (const [action, end] of expires)
      if (end <= time) transition(action, end, false, false, 'legacy')
  }

  function post({action, at, down, repeated = false, source = 'kitty'}) {
    const time = at + offset
    if ((!buttons.has(action) && action !== 'fastForward') || !Number.isFinite(time) ||
        typeof down !== 'boolean' || typeof repeated !== 'boolean') throw TypeError('Invalid button event.')
    if (action === 'fastForward' && !profile.speeds.includes(4)) return false
    if (time < cutoff) return false
    if (time < last) throw RangeError('Input arrived out of order.')
    last = time
    expire(time)
    return transition(action, time, down, repeated, source)
  }

  // Button edges wait for hardware samples. Speed edges are wall-time
  // boundaries, even if a whole press and release fit inside one frame.
  function drain(time, setSpeed) {
    expire(time)
    while (speeds.length && speeds[0].at <= time) setSpeed(speeds.shift().rate)
  }
  function nextChange() {
    return Math.min(speeds[0]?.at ?? Infinity, ...expires.values())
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

  function current(at) {
    return Number.isFinite(at) && at + offset >= cutoff
  }
  function setSpeedMode(mode) {
    if (!['hold','toggle'].includes(mode) || fast || speedKey.keyboard || speedKey.pad || speeds.length)
      throw Error('Clear speed input before changing mode.')
    speedMode=mode
  }
  return {post, sample, clear, drain, nextChange, current, setSpeedMode, status: () => ({pending, late})}
}
