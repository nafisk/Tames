import {timing} from './profile.mjs'
import {fingerprintId, limits} from '../contracts/records.mjs'

const checkpointActions = ['autosave', 'detach', 'slots', 'save-slot', 'load-slot', 'undo',
  'switch-rollback', 'capture', 'restore']
const ordinary = ['play', 'pause', 'reset', 'leave-without-saving']

export const avTolerance = 0.0001

function withinTolerance(actual, expected) {
  return Number.isFinite(actual) && actual > 0 &&
    Math.abs(actual - expected) <= expected * avTolerance
}

export function verifyAv(profile, details, {allowAspectChange = false} = {}) {
  const reported = timing(details)
  if (reported.width !== profile.width || reported.height !== profile.height)
    throw Object.assign(RangeError('Reported video dimensions do not match profile.'), {code: 'EAV', field: 'geometry'})
  if (reported.sampleRate !== profile.sampleRate || reported.channels !== profile.channels)
    throw Object.assign(RangeError('Reported audio sample rate does not match profile.'), {code: 'EAV', field: 'sampleRate'})
  if (!withinTolerance(reported.fps, profile.fps))
    throw Object.assign(RangeError('Reported frame rate is outside profile tolerance.'), {code: 'EAV', field: 'fps'})
  if (!allowAspectChange && !withinTolerance(reported.aspect, profile.aspect))
    throw Object.assign(RangeError('Reported aspect ratio is outside profile tolerance.'), {code: 'EAV', field: 'aspect'})
  return reported
}

function checkFrame(profile, frame, haveFrame) {
  if (!frame || frame.width !== profile.width || frame.height !== profile.height)
    throw Object.assign(RangeError('Step frame dimensions do not match profile.'), {code: 'EFRAME'})
  if (!Number.isFinite(frame.aspect) || frame.aspect <= 0 || frame.aspect > 64)
    throw Object.assign(RangeError('Step frame aspect ratio is invalid.'), {code: 'EFRAME'})
  if (typeof frame.duplicate !== 'boolean')
    throw Object.assign(TypeError('Step frame duplicate flag is invalid.'), {code: 'EFRAME'})
  if (frame.duplicate && (!haveFrame || !frame.pixels))
    throw Object.assign(Error('Duplicate frame without a prior picture.'), {code: 'EFIRSTREPEAT'})
  if (frame.pixels !== null && (!(frame.pixels instanceof Uint32Array) || frame.pixels.buffer instanceof SharedArrayBuffer ||
      frame.pixels.length !== profile.width * profile.height)) {
    throw Object.assign(RangeError('Step frame pixel buffer length is invalid.'), {code: 'EFRAME'})
  }
  if (!(frame.samples instanceof Int16Array) || frame.samples.buffer instanceof SharedArrayBuffer ||
      frame.samples.length % profile.channels !== 0)
    throw Object.assign(RangeError('Step stereo sample buffer is invalid.'), {code: 'EAUDIO'})
}

export function capability(info, action) {
  const missing = reason => ({enabled: false, reason})
  if (['import-memory', 'export-memory'].includes(action) && !info.portableMemory)
    return missing('This cartridge format has no verified portable save support.')
  if (checkpointActions.includes(action)) {
    if (!info.snapshots) return missing('This emulator cannot save and restore exact positions.')
  } else if (action === 'read-memory' || action === 'export-memory') {
    if (!info.readMemory) return missing('This game has no readable cartridge memory.')
  } else if (action === 'seed-memory' || action === 'import-memory') {
    if (!info.seedMemory) return missing('This emulator cannot initialize cartridge memory.')
    if (action === 'import-memory' && (!info.readMemory || !info.snapshots))
      return missing('Import requires readback and a protected checkpoint.')
  } else if (!ordinary.includes(action)) return missing('Unknown player action.')
  return {enabled: true}
}

export function requireCapability(info, action) {
  const result = capability(info, action)
  if (!result.enabled) throw Object.assign(Error(result.reason), {code: 'EUNSUPPORTED', action})
}

function describe(profile, core, allowAspectChange = false) {
  const {save} = profile
  const details = core.describe()
  const {build, memory, clock, maxStateBytes} = details
  fingerprintId(build)
  if (save && !save.accepts(build))
    throw Object.assign(Error('Incompatible save build.'), {code: 'EINCOMPATIBLE'})
  if (!profile.memory.includes(memory) || typeof clock !== 'boolean' ||
      (profile.clock === 'none' && clock) || (profile.clock === 'required' && !clock))
    throw TypeError('Unexpected cartridge memory or clock')
  if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < 0 ||
      maxStateBytes > (save?.maxima.state ?? limits.state))
    throw RangeError('Invalid checkpoint limit')
  const snapshots = maxStateBytes > 0 && typeof core.capture === 'function' &&
    typeof core.restore === 'function'
  const info = Object.freeze({system: profile.id, buttons:profile.buttons, build: Object.freeze({...build}),
    ...verifyAv(profile, details, {allowAspectChange}),
    memory, clock, snapshots, maxStateBytes: snapshots ? maxStateBytes : 0,
    portableMemory: details.portableMemory === true && memory !== 'none' &&
      (save ? !clock && save.portable(memory) : memory !== 'undetected'),
    readMemory: memory !== 'none' && typeof core.readMemory === 'function',
    seedMemory: memory !== 'none' && typeof core.seedMemory === 'function'})
  if (save) {
    requireCapability(info, 'restore')
    if (maxStateBytes < save.stateBase ||
        !save.memorySizes[memory].some(size => save.stateBytes(size) <= maxStateBytes))
      throw RangeError('Checkpoint limit cannot fit cartridge state.')
    if (memory !== 'none') requireCapability(info, 'read-memory')
    if (info.portableMemory) requireCapability(info, 'seed-memory')
  }
  return info
}

// A driver owns native formats, button bits and teardown of partial opens.
// After open succeeds the host owns exactly one close, even on validation failure.
export function adapterFor(profile, driver) {
  return Object.freeze({profile, probe: profile.probe, open(rom, options) {
    const core = driver.open(rom, options)
    let closed = false
    function close() {
      if (closed) return
      closed = true
      core.close()
    }
    function live() {
      if (closed) throw Object.assign(Error('Emulator closed'), {code: 'ECLOSED'})
    }
    try {
      for (const method of ['describe', 'step', 'resetAudio', 'reset', 'close'])
        if (typeof core[method] !== 'function') throw TypeError('Missing adapter method ' + method)
      let info = describe(profile, core), haveFrame = false
      function current(action) {
        live()
        // Cartridge detection can finish after the first step.
        if (action === 'import-memory' || action === 'export-memory' || (profile.save && action === 'read-memory'))
          info = describe(profile, core, true)
        return info
      }
      function perform(action, fn) {
        requireCapability(current(action), action)
        return fn()
      }
      function boundedSnapshot(snapshot) {
        if (profile.save) {
          const state = snapshot?.payloads?.state
          if (!(state instanceof Uint8Array) || state.buffer instanceof SharedArrayBuffer ||
              state.byteLength < profile.save.stateBase || state.byteLength > info.maxStateBytes)
            throw Object.assign(RangeError('Invalid checkpoint state size.'), {code: 'ECHECKPOINT'})
        }
        return snapshot
      }
      return Object.freeze({
        close,
        describe() {
          live()
          info = describe(profile, core, true)
          return info
        },
        capability(action) { return capability(current(action), action) },
        perform,
        step(held = []) {
          live()
          const buttons = new Set(held)
          for (const button of buttons)
            if (!profile.buttons.includes(button)) throw RangeError('Unknown logical button')
          const result = core.step(buttons)
          checkFrame(profile, result, haveFrame)
          if (result.pixels) haveFrame = true
          return result
        },
        resetAudio() { live(); return core.resetAudio() },
        reset() { live(); haveFrame = false; return core.reset() },
        capture() { return perform('capture', () => boundedSnapshot(core.capture())) },
        restore(state) {
          const frame = perform('restore', () => core.restore(boundedSnapshot(state)))
          info = describe(profile, core)
          haveFrame = !!frame?.pixels
          return frame
        },
        readMemory() {
          return perform('read-memory', () => {
            const bytes = core.readMemory()
            if (profile.save && (!(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer ||
                !profile.save.memorySizes[info.memory].includes(bytes.byteLength)))
              throw Object.assign(Error('Invalid cartridge memory.'), {code: 'EMEMORY'})
            return bytes
          })
        },
        // A snapshot-free driver confirms only after durable write and readback.
        // It can recheck ownership but cannot release the host's lock.
        async flushMemory({dir, assertHeld}) {
          live()
          try {
            assertHeld()
            if (info.snapshots || info.memory === 'none' || await core.flushMemory?.({dir, assertHeld}) !== true)
              throw Error('Unconfirmed cartridge memory flush.')
            assertHeld()
          } catch (cause) {
            throw Object.assign(Error('Could not flush cartridge memory.', {cause}), {code:'EMEMORY'})
          }
        },
        ...(typeof core.seedCartridge === 'function' && {
          seedCartridge(snapshot) {
            live()
            try {
              const readback = core.seedCartridge(snapshot)
              info = describe(profile, core)
              return readback
            } catch (error) {
              // Refusing to seed an already running game leaves it intact.
              if (error.code !== 'EBUSY') close()
              throw error
            }
          }
        }),
        seedMemory(bytes) { return perform('seed-memory', () => core.seedMemory(bytes)) }
      })
    } catch (error) {
      if (typeof core?.close === 'function') close()
      throw error
    }
  }})
}
