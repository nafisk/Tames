import {audioOptions} from './audio-compat.mjs'
import {gbaBindings} from '../contracts/bindings.mjs'
import {checksum, expect, limits} from '../contracts/records.mjs'
import {gbaMaxBytes, gbaMinBytes, identifyGba, readGba, validateGba} from './identity.mjs'

const maxRomBytes = 64 * 1024 * 1024
const profiles = new WeakSet()

export const isSystemProfile = profile => profiles.has(profile)

function requireValue(ok, field) {
  if (!ok) throw TypeError('Invalid system ' + field)
}

export function checkLabel(name) {
  requireValue(typeof name === 'string' && name.trim() && name.length <= 64 &&
    name.isWellFormed() && !/[\p{Cc}\p{Bidi_Control}]/u.test(name), 'name')
}

export function stereoBudget(sampleRate, fps, capacity = audioOptions.capacity, maxAudioFrames) {
  const fill = Math.floor(sampleRate * .05)
  const target = fill + Math.floor(fill / 2)
  const burst = Math.ceil(sampleRate / fps) + 32
  // Same worst-case expansion as sound_room at +250 ppm and 1x.
  const room = Math.floor((capacity - target) * 1000000 / 1000250)
  if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000 ||
      !Number.isFinite(fps) || fps <= 0 || fps > 1000 || !Number.isSafeInteger(capacity) || room < 2 * burst)
    throw RangeError('Stereo output needs room for two bursts above target.')
  if (maxAudioFrames !== undefined && (!Number.isSafeInteger(maxAudioFrames) ||
      maxAudioFrames < 1 || maxAudioFrames > room))
    throw RangeError('Invalid stereo batch limit.')
  return {fill, target, burst, room, stallMs: Math.max(150, capacity * 1000 / sampleRate)}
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

function saveRules(profile, rules) {
  const {id, modes, memory, clock} = profile
  const {stateBase, stateBytes, memorySizes, clockFormat, maxima, layout, accepts, portable} = rules
  requireValue(typeof layout === 'function' && typeof accepts === 'function' &&
    typeof portable === 'function' && typeof stateBytes === 'function' &&
    Number.isSafeInteger(stateBase) && stateBase > 0 && stateBase <= maxima.state, 'serializer')
  requireValue(typeof clockFormat === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(clockFormat) &&
    (clock === 'none') === (clockFormat === 'none') && (clock === 'none') === (maxima.clock === 0), 'clock format')
  for (const part of ['state','battery','clock'])
    requireValue(Number.isSafeInteger(maxima[part]) && maxima[part] >= 0 && maxima[part] <= limits[part],
      'save limit')
  requireValue(memory.every(kind => Object.hasOwn(memorySizes, kind)), 'memory sizes')
  const sizes = {}
  for (const [kind, values] of Object.entries(memorySizes)) {
    requireValue(/^[a-z][a-z0-9-]{0,31}$/.test(kind) && Array.isArray(values) && values.length &&
      new Set(values).size === values.length && [...values].every(n =>
        Number.isSafeInteger(n) && n >= 0 && n <= maxima.battery), 'memory sizes')
    sizes[kind] = Object.freeze([...values])
  }
  const frame = (modes ?? [profile]).reduce((max, mode) => Math.max(max, mode.width * mode.height * 4), 0)
  requireValue(maxima.frame === undefined || (Number.isSafeInteger(maxima.frame) &&
    frame <= maxima.frame && maxima.frame <= limits.frame), 'frame limit')
  return Object.freeze({system:id, ...timing(profile), ...(modes && {modes}), stateBase, stateBytes, clockFormat,
    maxima:Object.freeze({...maxima, frame}), memorySizes:Object.freeze(sizes),
    layout, accepts, portable})
}

export function systemProfile(spec) {
  requireValue(spec && typeof spec === 'object', 'profile')
  const {id, name, extensions = [spec.extension], firmware, probe, bindings, memory, clock,
    validate: check, speeds = [1]} = spec
  const model = spec.model ?? id
  const minBytes = spec.minBytes ?? 1
  const maxBytes = spec.maxBytes ?? maxRomBytes
  requireValue(typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id), 'ID')
  requireValue(typeof model === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(model), 'model')
  checkLabel(name)
  requireValue(Array.isArray(extensions) && extensions.length && new Set(extensions).size === extensions.length &&
    [...extensions].every(ext => typeof ext === 'string' && /^\.[a-z0-9]{1,10}$/.test(ext)), 'extensions')
  requireValue(typeof probe === 'function', 'file probe')
  requireValue(Array.isArray(speeds) && speeds[0] === 1 &&
    (speeds.length === 1 || (speeds.length === 2 && speeds[1] === 4)), 'speeds')
  requireValue(Number.isSafeInteger(minBytes) && minBytes >= 1 &&
    Number.isSafeInteger(maxBytes) && maxBytes >= minBytes && maxBytes <= maxRomBytes, 'ROM size limits')
  requireValue(check === undefined || typeof check === 'function', 'ROM validator')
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
  const validate = id === 'gba' && check === validateGba &&
    minBytes === gbaMinBytes && maxBytes === gbaMaxBytes ? validateGba : rom => {
    bounds(rom)
    check?.(rom)
  }
  const identify = validate === validateGba ? identifyGba : rom => {
    validate(rom)
    return Object.freeze({system: id, digest: checksum(rom)})
  }
  const profile = {id, model, name, extension: extensions[0], minBytes, maxBytes, firmware, probe, validate, identify,
    ...timing(spec), speeds: Object.freeze([...speeds]), clock, memory: Object.freeze([...memory]),
    buttons: Object.freeze(buttons), bindings: Object.freeze({...bindings})}
  if (spec.modes !== undefined) {
    requireValue(Array.isArray(spec.modes) && spec.modes.length, 'audiovisual modes')
    profile.modes = Object.freeze(Array.from(spec.modes, mode => Object.freeze(timing(mode))))
  }
  if (spec.maxAudioFrames !== undefined) {
    for (const mode of profile.modes ?? [profile])
      stereoBudget(mode.sampleRate, mode.fps, undefined, spec.maxAudioFrames)
    profile.maxAudioFrames = spec.maxAudioFrames
  }
  if (spec.explainHeader !== undefined) {
    requireValue(typeof spec.explainHeader === 'function', 'header diagnostic')
    Object.defineProperty(profile, 'explainHeader', {value:spec.explainHeader})
  }
  // A spread used to define a different system must opt into its own serializer.
  if (spec.save !== undefined) Object.defineProperty(profile, 'save', {value: saveRules(profile, spec.save)})
  // Legacy callers spread a single-suffix profile and override just extension.
  Object.defineProperty(profile, 'extensions', {value: Object.freeze([...extensions]), enumerable: extensions.length > 1})
  profiles.add(profile)
  return Object.freeze(profile)
}

// The v11 extension header is present only with nonempty cartridge RAM.
const stateBase = 0x61000
const stateBytes = size => stateBase + (size ? 48 : 32) + size + 16
const battery = 131072

// No native libraries are loaded to browse a library or inspect a game.
export const gba = systemProfile({
  id: 'gba', model: 'gba', name: 'Game Boy Advance', extensions: ['.gba'], speeds: [1, 4],
  minBytes: gbaMinBytes, maxBytes: gbaMaxBytes,
  firmware: 'none', probe: readGba, validate: validateGba,
  fps: 16777216 / 280896, width: 240, height: 160, aspect: 3 / 2,
  sampleRate: 65536, channels: 2, clock: 'optional',
  memory: ['none', 'undetected', 'eeprom', 'sram', 'flash'],
  save: {
    stateBase, stateBytes, clockFormat: 'cartridge-v1',
    memorySizes: {none:[0], undetected:[battery], sram:[32768], flash:[65536, battery], eeprom:[512, 8192]},
    maxima: {state: stateBytes(battery), battery, clock: 20},
    accepts: build => build.adapter === 'mgba' && build.serialization === 11,
    portable: kind => kind !== 'undetected',
    layout(kind, clock, size) {
      expect(clock === 'none' || clock === this.clockFormat, 'clock policy')
      expect(Object.hasOwn(this.memorySizes, kind) && this.memorySizes[kind].includes(size), 'cartridge')
      return stateBytes(size)
    }
  },
  bindings: gbaBindings
})
