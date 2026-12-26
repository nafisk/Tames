import {readGba} from '../identity.mjs'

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

export function systemProfile(spec) {
  const {id, name, extension, firmware, probe, bindings, memory, clock} = spec
  requireValue(typeof id === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(id), 'ID')
  requireValue(typeof name === 'string' && name.length > 0 && name.length <= 64 &&
    !/\p{Cc}/u.test(name), 'name')
  requireValue(typeof extension === 'string' && /^\.[a-z0-9]{1,10}$/.test(extension) &&
    typeof probe === 'function', 'file probe')
  requireValue(['none', 'optional', 'required'].includes(firmware), 'firmware policy')
  const buttons = Object.keys(bindings)
  requireValue(buttons.length > 0 && buttons.length <= 64 &&
    buttons.every(b => /^[a-z][a-z0-9-]{0,31}$/.test(b)), 'buttons')
  const keys = Object.values(bindings)
  requireValue(new Set(keys).size === keys.length &&
    keys.every(key => typeof key === 'string' && /^[a-z0-9-]{1,32}$/.test(key)), 'bindings')
  requireValue(Array.isArray(memory) && memory.length && new Set(memory).size === memory.length &&
    memory.every(type => typeof type === 'string' && /^[a-z][a-z0-9-]*$/.test(type)), 'memory')
  requireValue(['none', 'optional', 'required'].includes(clock), 'clock')
  return Object.freeze({id, name, extension, firmware, probe, ...timing(spec), clock,
    memory: Object.freeze([...memory]), buttons: Object.freeze(buttons),
    bindings: Object.freeze({...bindings})})
}

// No native libraries are loaded to browse a library or inspect a game.
export const gba = systemProfile({
  id: 'gba', name: 'Game Boy Advance', extension: '.gba', firmware: 'none', probe: readGba,
  fps: 16777216 / 280896, width: 240, height: 160, aspect: 3 / 2,
  sampleRate: 65536, channels: 2, clock: 'optional',
  memory: ['none', 'undetected', 'eeprom', 'sram', 'flash'],
  bindings: {up: 'up', down: 'down', left: 'left', right: 'right',
    a: 'z', b: 'x', l: 'a', r: 's', start: 'return', select: 'backspace'}
})

export const systems = Object.freeze([gba])
