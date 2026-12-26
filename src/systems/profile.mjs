import {gbaBindings} from '../contracts/bindings.mjs'
import {checksum, gbaSave} from '../contracts/records.mjs'
import {gbaMaxBytes, gbaMinBytes, identifyGba, readGba, validateGba} from './identity.mjs'

const maxRomBytes = 64 * 1024 * 1024

function requireValue(ok, field) {
  if (!ok) throw TypeError('Invalid system ' + field)
}

export function timing({fps, width, height, aspect, sampleRate, channels}) {
  requireValue(Number.isFinite(fps) && fps > 0 && fps <= 1000, 'frame rate')
  requireValue(Number.isInteger(width) && Number.isInteger(height) &&
    width > 0 && height > 0 && width <= 4096 && height <= 4096 &&
    width * height <= 4194304, 'geometry')
  requireValue(Number.isFinite(aspect) && aspect > 0 && aspect <= 64, 'aspect ratio')
  requireValue(Number.isInteger(sampleRate) && sampleRate >= 8000 && sampleRate <= 192000 &&
    channels === 2, 'stereo sample rate')
  return {fps, width, height, aspect, sampleRate, channels}
}

function defaultValidate(minBytes, maxBytes) {
  return rom => {
    if (!(rom instanceof Uint8Array) || rom.buffer instanceof SharedArrayBuffer ||
        rom.length < minBytes || rom.length > maxBytes)
      throw RangeError('Invalid ROM byte length')
  }
}

export function systemProfile(spec) {
  requireValue(spec && typeof spec === 'object', 'profile')
  const {id, name, extension, firmware, probe, bindings, memory, clock} = spec
  const model = spec.model ?? id
  const minBytes = spec.minBytes ?? 1
  const maxBytes = spec.maxBytes ?? maxRomBytes
  requireValue(typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id), 'ID')
  requireValue(typeof model === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(model), 'model')
  requireValue(typeof name === 'string' && name.length > 0 && name.length <= 64 &&
    !/\p{Cc}/u.test(name), 'name')
  requireValue(typeof extension === 'string' && /^\.[a-z0-9]{1,10}$/.test(extension) &&
    typeof probe === 'function', 'file probe')
  requireValue(Number.isSafeInteger(minBytes) && minBytes >= 1 &&
    Number.isSafeInteger(maxBytes) && maxBytes >= minBytes && maxBytes <= maxRomBytes, 'ROM size limits')
  requireValue(spec.validate === undefined || typeof spec.validate === 'function', 'ROM validator')
  requireValue(['none', 'optional', 'required'].includes(firmware), 'firmware policy')
  requireValue(bindings && typeof bindings === 'object' && !Array.isArray(bindings), 'bindings')
  const buttons = Object.keys(bindings)
  requireValue(buttons.length > 0 && buttons.length <= 64 &&
    buttons.every(b => /^[a-z][a-z0-9-]{0,31}$/.test(b)), 'buttons')
  const keys = Object.values(bindings)
  requireValue(new Set(keys).size === keys.length &&
    keys.every(key => typeof key === 'string' && /^[a-z0-9-]{1,32}$/.test(key)), 'bindings')
  requireValue(Array.isArray(memory) && memory.length && new Set(memory).size === memory.length &&
    memory.every(type => typeof type === 'string' && /^[a-z][a-z0-9-]*$/.test(type)), 'memory')
  requireValue(['none', 'optional', 'required'].includes(clock), 'clock')
  const bounds = defaultValidate(minBytes, maxBytes)
  const validate = id === 'gba' && spec.validate === validateGba &&
    minBytes === gbaMinBytes && maxBytes === gbaMaxBytes ? validateGba : rom => {
    bounds(rom)
    spec.validate?.(rom)
  }
  const identify = validate === validateGba ? identifyGba : rom => {
    validate(rom)
    return Object.freeze({system: id, digest: checksum(rom)})
  }
  return Object.freeze({id, model, name, extension, minBytes, maxBytes, firmware, probe, validate, identify,
    ...timing(spec), clock, memory: Object.freeze([...memory]), buttons: Object.freeze(buttons),
    bindings: Object.freeze({...bindings})})
}

// No native libraries are loaded to browse a library or inspect a game.
export const gba = systemProfile({
  id: gbaSave.system, model: 'gba', name: 'Game Boy Advance', extension: '.gba',
  minBytes: gbaMinBytes, maxBytes: gbaMaxBytes,
  firmware: 'none', probe: readGba, validate: validateGba,
  fps: 16777216 / 280896, width: gbaSave.width, height: gbaSave.height, aspect: 3 / 2,
  sampleRate: 65536, channels: 2, clock: 'optional',
  memory: ['none', 'undetected', 'eeprom', 'sram', 'flash'],
  bindings: gbaBindings
})
