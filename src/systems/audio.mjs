import {dlopen} from 'node:ffi'
import {lstatSync, realpathSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {audioOptions, expectedAudioBuild} from './audio-compat.mjs'

const native = fileURLToPath(new URL('../../.native', import.meta.url))
const candidate = join(native, 'candidate')
const size = {arguments: [], return: 'uint32'}
const symbols = {
  sound_build: {arguments: ['buffer', 'uint32'], return: 'int32'},
  sound_capacity: size, sound_capacity_bytes: size,
  sound_menu_start: {arguments: ['uint32'], return: 'int32'},
  sound_menu_command: {arguments: ['uint32','uint32','uint32'], return: 'int32'},
  sound_menu_trace: {arguments: ['uint32','buffer','uint32'], return: 'int32'},
  sound_menu_now: {arguments: [], return: 'double'},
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
}

function checkDirectory(path, mask) {
  const dir = lstatSync(path)
  if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & mask))
    throw Error('Invalid audio directory.')
}

function bindAudio(dir) {
  checkDirectory(native, 0o022)
  checkDirectory(candidate, 0o077)
  if (dir !== candidate) checkDirectory(dir, 0o077)
  const file = join(dir, 'audio.dylib')
  const stat = lstatSync(file)
  if (!stat.isFile() || stat.uid !== process.getuid() || stat.nlink !== 1 ||
      (stat.mode & 0o022) || realpathSync(file) !== file)
    throw Error('Invalid audio library.')

  const handle = dlopen(file, symbols)
  try {
    const expected = Buffer.from(expectedAudioBuild.inputs + '\0')
    const actual = Buffer.alloc(expected.length, 0xff)
    const abi = handle.functions.sound_build(actual, actual.length)
    if (abi !== expectedAudioBuild.abi || !actual.equals(expected) ||
        handle.functions.sound_capacity() !== audioOptions.capacity ||
        handle.functions.sound_capacity_bytes() !== audioOptions.capacity * 4)
      throw Error('Incompatible audio library.')
    return handle
  } catch (error) {
    handle.lib.close()
    throw error
  }
}

export function loadCandidateAudio() {
  return bindAudio(candidate)
}

// The preflight child checks the promoted library without opening a stream.
if (import.meta.main) {
  try {
    loadCandidateAudio().lib.close()
    process.stdout.write(JSON.stringify(expectedAudioBuild))
  } catch (error) {
    process.exitCode = error.code === 'ENOENT' ? 2 : 1
  }
}

// A build can inspect an unpublished stage, but cannot choose a library path.
export function probeStagedAudio(name) {
  if (typeof name !== 'string' || !/^build\.[A-Za-z0-9]{8}$/.test(name))
    throw Error('Invalid audio stage.')
  const {lib} = bindAudio(join(candidate, name))
  lib.close()
  return expectedAudioBuild
}
