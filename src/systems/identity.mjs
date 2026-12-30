import fs from 'node:fs'
import {extname, join, resolve} from 'node:path'
import {checksum} from '../contracts/records.mjs'

export const gbaMinBytes = 192
export const gbaMaxBytes = 32 * 1024 * 1024
export const gbaLimits = Object.freeze({minBytes: gbaMinBytes, maxBytes: gbaMaxBytes})

function gbaBytes(rom) {
  if (!(rom instanceof Uint8Array) || rom.buffer instanceof SharedArrayBuffer)
    throw Error('Expected an uncompressed GBA ROM up to 32 MiB.')
  return Buffer.isBuffer(rom) ? rom : Buffer.from(rom.buffer, rom.byteOffset, rom.byteLength)
}

// Mirror the pinned core's cartridge probe. An unfixed homebrew header can
// have an empty logo area. A firmware interrupt table is never a cartridge.
export function validateGba(rom) {
  const bytes = gbaBytes(rom)
  if (bytes.length < gbaMinBytes || bytes.length > gbaMaxBytes)
    throw Error('Expected an uncompressed GBA ROM up to 32 MiB.')
  if (bytes[3] !== 0xea || (bytes[0xb2] !== 0x96 && bytes.subarray(4, 0xa0).some(Boolean)))
    throw Error('Invalid GBA header. Select an uncompressed .gba game.')
  for (let offset = 2; offset < 28; offset += 4) {
    if (bytes.readUInt16LE(offset) !== 0xea00) return
  }
  throw Error('Expected a game cartridge, found a firmware image.')
}

export function identifyGba(rom) {
  const bytes = gbaBytes(rom)
  validateGba(bytes)
  return Object.freeze({system: 'gba', digest: checksum(bytes)})
}

export function readGba(path, options) {
  return readCartridge(path, {extension: '.gba', ...gbaLimits, identify: identifyGba},
    '192 bytes through 32 MiB', options)
}

// Restricted trials and non-Windows profiles never import the binding.
let fileService
if (process.platform === 'win32' && !process.permission &&
    process.execPath === join(import.meta.dirname,'../../node.exe') &&
    [join(import.meta.dirname,'../../terminal.mjs'),join(import.meta.dirname,'../data/player-worker.mjs')].includes(process.argv[1])) {
  const {verifiedWindowsFiles} = await import('./windows-files.mjs')
  fileService = verifiedWindowsFiles
}

const operations = ['source','read','sync','create','resume','directory','mkdir',
  'shared','exclusive','ensureShared','ensureExclusive','stage','stageDirectory','newTarget','replaceTarget','sourceDirectory']
const destinations = new WeakMap()
const codes = {2:'ENOENT',3:'ENOENT',5:'EACCES',17:'EXDEV',32:'EBUSY',33:'EBUSY',50:'ENOTSUP',53:'ENOTSUP',
  80:'EEXIST',87:'EINVAL',123:'EINVAL',183:'EEXIST',206:'ENAMETOOLONG',267:'ENOTDIR',
  1006:'ESTALE',1920:'ELOOP',4395:'ELOOP',0xe0000001:'EUNCERTAIN'}

function checkFile(status) {
  if (status === 0) return
  const code = codes[status] ?? 'EIO'
  throw Object.assign(Error('Windows file check failed (' + code + ').'), {code})
}

// Keep native pointers inside this closure. A closed source cannot be reused
// by a retained visitor, including after a failed verification.
export function openWindowsFile(path, operation) {
  const mode = operations.indexOf(operation)
  if (mode < 0 || typeof path !== 'string' || path.length > 32000 || !path.isWellFormed() ||
      !/^[a-z]:\\/i.test(path) || /[\p{Cc}\p{Bidi_Control}\u2028\u2029]/u.test(path)) checkFile(123)
  path = path[0].toUpperCase() + path.slice(1)
  const api = fileService?.()
  if (!api) throw Error('Verified Windows file service unavailable.')
  const out = Buffer.alloc(440), name = Buffer.from(path+'\0','utf16le')
  checkFile(api.tames_file_open(name, path.length, mode, out))
  let handle = out.readBigUInt64LE()
  function current() {
    if (!handle) throw Object.assign(Error('Source is closed.'), {code:'EBADF'})
    return handle
  }
  function close() {
    if (handle) api.tames_file_close(handle)
    handle = 0n
  }
  try {
    current()
    // The source handle supplies the verified spelling of each component.
    const source = operation === 'source' || operation === 'sourceDirectory'
    if (source) path = name.toString('utf16le',0,name.length-2)
    const info = Object.freeze({path, dev:out.readBigUInt64LE(8), ino:out.toString('hex',16,32),
      size:out.readBigInt64LE(32), mtimeNs:out.readBigInt64LE(40)*100n, ctimeNs:out.readBigInt64LE(48)*100n,
      owner:source ? undefined : out.toString('utf16le',56).split('\0',1)[0]})
    if (info.size < 0n || info.size > Number.MAX_SAFE_INTEGER)
      throw Object.assign(Error('The file is too large.'), {code:'EFBIG'})
    function check(flush = false) {
      checkFile(api.tames_file_check(current(), Number(flush)))
    }
    if (operation === 'sourceDirectory') return Object.freeze({info,check:() => check(),close})
    function read(bytes, offset = 0) {
      if (!Buffer.isBuffer(bytes) || !Number.isSafeInteger(offset) || offset < 0) checkFile(87)
      const size = bytes.length
      if (size > 0xffffffff || offset + size > info.size) checkFile(87)
      const pointer = current()
      if (size) checkFile(api.tames_file_read(pointer, BigInt(offset), bytes, size))
      return bytes
    }
    function append(bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.buffer instanceof SharedArrayBuffer) checkFile(87)
      const size = bytes.length
      if (size > 0xffffffff) checkFile(87)
      const pointer = current()
      if (size) checkFile(api.tames_file_append(pointer, bytes, size))
    }
    function mark(text) {
      if (typeof text !== 'string' || !/^(?:1|[1-9][0-9]{0,9}\n)$/.test(text)) checkFile(87)
      const bytes = Buffer.from(text)
      checkFile(api.tames_lock_mark(current(), bytes, bytes.length))
    }
    function publish(target) {
      const destination = destinations.get(target)
      if (!destination) checkFile(87)
      checkFile(api.tames_file_publish(current(), destination()))
    }
    const writableLock = operation === 'exclusive' || operation === 'ensureExclusive'
    const stage = operation === 'stage' || operation === 'stageDirectory'
    const file = Object.freeze({info, read, check, close, append, ...(writableLock && {mark}), ...(stage && {publish})})
    if (operation === 'newTarget' || operation === 'replaceTarget') destinations.set(file, current)
    return file
  } catch (error) {
    close()
    throw error
  }
}

export function readCartridge(path, {extension, minBytes, maxBytes, identify}, range, {noFollow = false} = {}) {
  if (typeof path !== 'string' || !path || path.includes('\0') || !path.isWellFormed() ||
      extname(path).toLowerCase() !== extension)
    throw Error('Select an uncompressed ' + extension + ' file.')
  if (process.platform === 'win32') {
    const file = openWindowsFile(path, 'source')
    try {
      const {size, path:location} = file.info
      if (size < minBytes || size > maxBytes)
        throw Error('Expected a regular ' + extension + ' file from ' + range + '.')
      const rom = file.read(Buffer.alloc(Number(size)))
      file.check()
      return {location, rom, identity:identify(rom)}
    } finally { file.close() }
  }
  const location = resolve(path)
  // O_NONBLOCK lets us inspect a named pipe without waiting for a writer.
  const fd = fs.openSync(location, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK |
    (noFollow ? fs.constants.O_NOFOLLOW : 0))
  try {
    const before = fs.fstatSync(fd, {bigint: true})
    if (!before.isFile() || before.size < minBytes || before.size > maxBytes)
      throw Error('Expected a regular ' + extension + ' file from ' + range + '.')
    const rom = Buffer.alloc(Number(before.size))
    const changed = 'The game changed while being read. Retry the open.'
    let offset = 0
    while (offset < rom.length) {
      const count = fs.readSync(fd, rom, offset, rom.length - offset, offset)
      if (!count) throw Error(changed)
      offset += count
    }
    const after = fs.fstatSync(fd, {bigint: true})
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs)
      throw Error(changed)
    const identity = identify(rom)
    return {location, rom, identity}
  } finally {
    fs.closeSync(fd)
  }
}
