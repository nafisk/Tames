import {dlopen} from 'node:ffi'
import {join} from 'node:path'
import {resolveSettings} from '../src/data/settings.mjs'

// Only the runner loads this module. The simulated console and the GBA
// share the same stereo output, independent of their native sample rates.
export function stereoOutput(kind = 'device') {
  if (kind === 'silent') return null
  if (!['device', 'offline'].includes(kind)) throw RangeError('Unknown sound output.')
  const sink = kind === 'device' ? 2 : 1
  const size = {arguments: [], return: 'uint32'}
  const {lib, functions: f} = dlopen(join(import.meta.dirname, '..', '.native/bridge.dylib'), {
    sound_start: {arguments: ['uint32', 'double', 'uint32', 'uint32'], return: 'int32'},
    sound_configure: {arguments: ['uint32', 'double', 'uint32'], return: 'int32'},
    sound_close: {arguments: [], return: 'void'},
    sound_submit: {arguments: ['buffer', 'uint32'], return: 'int32'},
    sound_read: {arguments: ['buffer', 'uint32'], return: 'uint32'},
    sound_depth: size, sound_room: size, sound_first: size, sound_underruns: size,
    sound_drops: size, sound_played: size, sound_saturation: size, sound_device_changed: size,
    sound_largest_pull: size, sound_minimum_depth: size,
    sound_shortage_request: size, sound_shortage_available: size,
    sound_correction: {arguments: [], return: 'int32'}
  })
  return {
    start: (hz, volume, speed) => f.sound_start(sink, hz, volume, speed) === 0,
    gain: (hz, volume) => f.sound_configure(sink, hz, volume) === 0,
    room: f.sound_room,
    changed: f.sound_device_changed,
    write(samples) {
      if (!(samples instanceof Int16Array) || samples.length % 2 || samples.length > 16384)
        throw TypeError('Expected interleaved signed stereo.')
      if (!samples.length) return true
      const bytes = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)
      return f.sound_submit(bytes, bytes.length) === 0
    },
    read(count) {
      if (kind !== 'offline' || !Number.isSafeInteger(count) || count < 1 || count > 8192)
        throw RangeError('Only the offline recorder can read stereo.')
      const pcm = new Int16Array(2 * count)
      const frames = f.sound_read(Buffer.from(pcm.buffer), count)
      return {pcm, frames}
    },
    metrics: () => ({depth: f.sound_depth(), first: f.sound_first(), played: f.sound_played(),
      drops: f.sound_drops(), underruns: f.sound_underruns(), saturation: f.sound_saturation(),
      correction: f.sound_correction(), largestPull: f.sound_largest_pull(),
      minimumDepth: f.sound_minimum_depth(), shortageRequest: f.sound_shortage_request(),
      shortageAvailable: f.sound_shortage_available()}),
    stop: f.sound_close,
    close() { f.sound_close(); lib.close() }
  }
}

export function gameAudio(player, {output, settings, scope = 'game', preferences = {},
  now = () => performance.now()} = {}) {
  const {sampleRate, fps} = player.describe()
  const burst = Math.ceil(sampleRate / fps) + 32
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
    if (!running || output.room() >= burst) {
      stalled = undefined
      return true
    }
    // Give a full device one buffer interval to resume pulling. A broken
    // device must never stall gameplay indefinitely.
    const time = now()
    stalled ??= time
    if (time - stalled < Math.max(150, 8192000 / sampleRate)) return false
    lost()
    return true
  }
  function write(samples) {
    // A change during emulation invalidates this entire burst.
    if (refreshDevice()) return
    start()
    if (running && !output.write(samples)) lost()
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
