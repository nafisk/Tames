import {resolveSettings} from '../data/settings.mjs'
import {audioOptions} from '../systems/audio-compat.mjs'

// The installed ABI 3 library predates the capacity query.
const legacyCapacity = 8192

export function stereoBudget(sampleRate, fps, capacity = audioOptions.capacity) {
  const fill = Math.floor(sampleRate * .05)
  const target = fill + Math.floor(fill / 2)
  const burst = Math.ceil(sampleRate / fps) + 32
  // Same worst-case expansion as sound_room at +250 ppm and 1x.
  const room = Math.floor((capacity - target) * 1000000 / 1000250)
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
      !Number.isFinite(fps) || fps <= 0 || !Number.isSafeInteger(capacity) || room < 2 * burst)
    throw RangeError('Stereo output needs room for two bursts above target.')
  return {fill, target, burst, room, stallMs: Math.max(150, capacity * 1000 / sampleRate)}
}

// Only the runner loads this module. The simulated console and the GBA
// share the same stereo output, independent of their native sample rates.
export function stereoOutput(kind = 'device', bindSound) {
  if (kind === 'silent') return null
  if (!['device', 'offline'].includes(kind)) throw RangeError('Unknown sound output.')
  const sink = kind === 'device' ? 2 : 1
  const {lib, functions: f} = bindSound()
  const capacity = f.sound_capacity?.() ?? legacyCapacity
  let closed = false
  function live() {
    if (closed) throw Object.assign(Error('Audio output closed.'), {code:'ECLOSED'})
    return f
  }
  function volume(value) {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw RangeError('Invalid game volume.')
    return value
  }
  return {
    capacity,
    start: (hz, level, speed) => live().sound_start(sink, hz, volume(level), speed) === 0,
    gain: (hz, level) => live().sound_configure(sink, hz, volume(level)) === 0,
    room: () => live().sound_room(),
    changed: () => live().sound_device_changed(),
    write(samples) {
      live()
      if (!(samples instanceof Int16Array) || samples.buffer instanceof SharedArrayBuffer ||
          samples.byteLength % 4 || samples.byteLength > capacity * 4)
        throw TypeError('Expected interleaved signed stereo.')
      if (!samples.length) return true
      const bytes = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
      return f.sound_submit(bytes, bytes.length) === 0
    },
    read(count) {
      live()
      if (kind !== 'offline' || !Number.isSafeInteger(count) || count < 1 || count > capacity)
        throw RangeError('Only the offline recorder can read stereo.')
      const pcm = new Int16Array(2 * count)
      const frames = f.sound_read(Buffer.from(pcm.buffer), count)
      return {pcm, frames}
    },
    metrics: () => ({depth: live().sound_depth(), first: f.sound_first(), played: f.sound_played(),
      drops: f.sound_drops(), underruns: f.sound_underruns(), saturation: f.sound_saturation(),
      correction: f.sound_correction(), largestPull: f.sound_largest_pull(),
      minimumDepth: f.sound_minimum_depth(), shortageRequest: f.sound_shortage_request(),
      shortageAvailable: f.sound_shortage_available()}),
    stop: () => live().sound_close(),
    close() {
      if (closed) return
      closed = true
      try { f.sound_close() } finally { lib.close() }
    }
  }
}

export function gameAudio(player, {output, settings, scope = 'game', preferences = {},
  now = () => performance.now()} = {}) {
  const {system, sampleRate, fps} = player.describe()
  const {burst, stallMs} = stereoBudget(sampleRate, fps, output?.capacity)
  // GB batches 512-frame callbacks across video boundaries. Reserve the
  // bridge's full step buffer, which fits within two nominal bursts.
  const stepLimit = system === 'gb' || system === 'gbc' ? 4096 : burst
  const initial = settings?.describe()
  if (initial?.needsChoice) throw Error('Choose fallback settings before opening audio.')
  const values = initial?.requested ?? resolveSettings({temporary: preferences}).requested
  let {volume, muted, muteFastForward} = values
  let previous = volume || 60, paused = true, speed = 1, failed = false, running = false
  let closed = false, stalled, stream = 0, temporary = initial?.temporaryOnly ?? false
  const audible = () => !closed && !paused && !muted && volume > 0 &&
    !(muteFastForward && speed === 4)
  function status() {
    return {volume, muted, muteFastForward, speed, temporary, failed, running, stream,
      effectiveVolume: running ? volume : 0, message: failed ? 'Audio off · M Retry' : null,
      metrics: closed ? null : output?.metrics() ?? null}
  }
  function reset() {
    if (closed) return
    ++stream
    stalled = undefined
    running = false
    output?.stop()
    player.resetAudio()
  }
  function lost() {
    failed = true
    reset()
  }
  function start() {
    if (!output || !audible() || running || failed) return
    if (output.start(sampleRate, volume, speed)) running = true
    else lost()
  }
  function refreshDevice() {
    if (!running || !output.changed?.()) return false
    reset()
    start()
    return true
  }
  function canStep() {
    refreshDevice()
    start()
    if (!running || output.room() >= stepLimit) {
      stalled = undefined
      return true
    }
    // Give a full device one buffer interval to resume pulling. A broken
    // device must never stall gameplay indefinitely.
    const time = now()
    stalled ??= time
    if (time - stalled < stallMs) return false
    lost()
    return true
  }
  function write(samples) {
    // A change during emulation invalidates this entire burst.
    if (refreshDevice()) return
    start()
    if (!running) return
    if (samples.byteLength > stepLimit * 4) return lost()
    // A route notification can race the native submit itself. Never replay
    // this burst after reopening the output.
    if (!output.write(samples) && !refreshDevice()) lost()
  }
  function change(field, value) {
    if (settings) {
      const updated = settings.edit(scope, field, value)
      temporary = updated.temporaryOnly
      return updated.requested[field]
    }
    return value
  }
  function action(name) {
    if (name === 'mute' && failed) {
      failed = false
      reset()
      start()
      return status()
    }
    const before = audible()
    if (name === 'mute') {
      if (!volume) {
        volume = change('volume', previous)
        if (muted) muted = change('muted', false)
      } else muted = change('muted', !muted)
    } else if (name === 'louder' || name === 'quieter') {
      const level = Math.max(0, Math.min(100, volume + (name === 'louder' ? 10 : -10)))
      if (level !== volume) volume = change('volume', level)
      if (volume > 0) previous = volume
    } else throw RangeError('Unknown audio action.')
    if (before !== audible()) reset()
    else if (running && !output.gain(sampleRate, volume)) lost()
    start()
    return status()
  }
  function control(edge, fresh) {
    if (!['mute', 'louder', 'quieter'].includes(edge.action)) return false
    if (fresh) action(edge.action)
    return true
  }
  return Object.freeze({action, status, control, lost, canStep, write, reset,
    configure(values) {
      if (!paused) throw Error('Pause before editing audio.')
      volume=values.volume
      muted=values.muted
      muteFastForward=values.muteFastForward
      if (volume>0) previous=volume
    },
    speed(rate) {
      if (![1, 4].includes(rate)) throw RangeError('Invalid playback speed.')
      if (speed !== rate) { speed = rate; reset() }
    },
    pause(value) { paused = value; reset() },
    close() {
      if (closed) return
      reset()
      closed = true
      output?.close()
    }
  })
}
