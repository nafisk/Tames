import {timing} from './profile.mjs'
import {fingerprintId, limits} from '../data/storage/schema.mjs'

const checkpointActions = ['autosave', 'detach', 'slots', 'save-slot', 'load-slot', 'undo',
  'switch-rollback', 'capture', 'restore']
const ordinary = ['play', 'pause', 'reset', 'leave-without-saving']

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

function describe(profile, core) {
  const details = core.describe()
  const {build, memory, clock, maxStateBytes} = details
  fingerprintId(build)
  if (!profile.memory.includes(memory) || typeof clock !== 'boolean' ||
      (profile.clock === 'none' && clock) || (profile.clock === 'required' && !clock))
    throw TypeError('Unexpected cartridge memory or clock')
  if (!Number.isSafeInteger(maxStateBytes) || maxStateBytes < 0 || maxStateBytes > limits.state)
    throw RangeError('Invalid checkpoint limit')
  const snapshots = maxStateBytes > 0 && typeof core.capture === 'function' &&
    typeof core.restore === 'function'
  return Object.freeze({system: profile.id, buttons:profile.buttons, build: Object.freeze({...build}), ...timing(details),
    memory, clock, snapshots, maxStateBytes: snapshots ? maxStateBytes : 0,
    portableMemory: details.portableMemory === true && !['none', 'undetected'].includes(memory),
    readMemory: memory !== 'none' && typeof core.readMemory === 'function',
    seedMemory: memory !== 'none' && typeof core.seedMemory === 'function'})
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
      let info = describe(profile, core)
      function current(action) {
        live()
        if (action === 'import-memory' || action === 'export-memory') info = describe(profile, core)
        return info
      }
      function perform(action, fn) {
        requireCapability(current(action), action)
        return fn()
      }
      return Object.freeze({
        close,
        describe() {
          live()
          info = describe(profile, core)
          return info
        },
        capability(action) { return capability(current(action), action) },
        perform,
        step(held = []) {
          live()
          const buttons = new Set(held)
          for (const button of buttons)
            if (!profile.buttons.includes(button)) throw RangeError('Unknown logical button')
          return core.step(buttons)
        },
        resetAudio() { live(); return core.resetAudio() },
        reset() { live(); return core.reset() },
        capture() { return perform('capture', () => core.capture()) },
        restore(state) {
          const frame = perform('restore', () => core.restore(state))
          info = describe(profile, core)
          return frame
        },
        readMemory() { return perform('read-memory', () => core.readMemory()) },
        seedMemory(bytes) { return perform('seed-memory', () => core.seedMemory(bytes)) }
      })
    } catch (error) {
      if (typeof core?.close === 'function') close()
      throw error
    }
  }})
}
