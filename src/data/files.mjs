import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {isAbsolute, join} from 'node:path'
import {getSystemErrorName, isDeepStrictEqual} from 'node:util'
import {openWindowsFile} from '../systems/identity.mjs'

const windows = process.platform === 'win32'
let system
function linuxStorage() {
  if (system) return system.functions
  checkPrivateDirectory(join(import.meta.dirname, '../../.native'))
  const image = fs.lstatSync(join(import.meta.dirname, '../../.native/storage.so'))
  if (!image.isFile() || image.uid !== process.getuid() || image.nlink !== 1 ||
      (image.mode & 0o022)) throw Error('Unsafe storage library.')
  system = process.getBuiltinModule('node:ffi').dlopen(join(import.meta.dirname, '../../.native/storage.so'), {
    tames_open: {arguments: ['buffer', 'uint32', 'uint32', 'uint32'], return: 'int32'},
    tames_rename: {arguments: ['buffer', 'buffer'], return: 'int32'}
  })
  return system.functions
}

function pathBytes(name) {
  if (!isAbsolute(name) || name.includes('\0')) throw Error('Invalid storage path')
  return Buffer.from(name + '\0')
}

export function openPrivate(path, flags, mode = 0, lock) {
  flags |= fs.constants.O_NONBLOCK
  if (process.platform === 'darwin') {
    // Darwin O_NOFOLLOW_ANY with O_SHLOCK or O_EXLOCK at open time.
    const locking = lock === 'shared' ? 0x10 : lock ? 0x20 : 0
    return fs.openSync(path, flags | 0x20000000 | locking, mode)
  }
  if (process.platform !== 'linux') throw Error('Unsupported storage platform.')
  const fd = linuxStorage().tames_open(pathBytes(path), flags, mode, lock === 'shared' ? 1 : lock ? 2 : 0)
  if (fd < 0) {
    const code = getSystemErrorName(fd)
    throw Object.assign(Error('Cannot open private file (' + code + ')'), {code})
  }
  return fd
}

export function renameExclusive(source, target) {
  const from = pathBytes(source), to = pathBytes(target)
  if (process.platform === 'linux') {
    if (!linuxStorage().tames_rename(from, to)) return
  } else if (process.platform === 'darwin') {
    system ??= process.getBuiltinModule('node:ffi').dlopen('/usr/lib/libSystem.B.dylib', {
      renamex_np: {arguments: ['buffer', 'buffer', 'uint32'], return: 'int32'}
    })
    if (!system.functions.renamex_np(from, to, 0x00000004)) return // RENAME_EXCL
  }
  throw Error('Could not install the new copy exclusively. Check for an existing file and available space.')
}

export function syncDirectory(dir) {
  const fd = openPrivate(dir, fs.constants.O_DIRECTORY | fs.constants.O_RDONLY)
  try { fs.fsyncSync(fd) }
  finally { fs.closeSync(fd) }
}

export function createPrivate(path, write) {
  if (windows) return windowsPrivate(path, 'create', write)
  const fd = openPrivate(path, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
  try {
    const result = write(fd)
    fs.fsyncSync(fd)
    return result
  } finally { fs.closeSync(fd) }
}

// The Windows callback receives the checked file, never a CRT descriptor.
// Keep all parent pins through the final name and identity comparison.
function windowsPrivate(path, operation, visit) {
  const file = openWindowsFile(path, operation)
  try {
    const result = visit(file, Number(file.info.size), file.info)
    file.check(['create','resume','sync'].includes(operation))
    return result
  } finally { file.close() }
}

function writeBytes(fd, bytes) {
  if (windows) fd.append(typeof bytes === 'string' ? Buffer.from(bytes) : bytes)
  else fs.writeFileSync(fd, bytes)
}

export function writeNew(path, bytes) {
  createPrivate(path, fd => writeBytes(fd, bytes))
}

// The caller proves this path belongs to the operation's private stage.
// Continue a short write only on the same descriptor and an exact prefix.
export function finishStaged(path, bytes) {
  if (windows) return windowsPrivate(path, 'resume', (file, size) => {
    if (size > bytes.length || !file.read(Buffer.alloc(size)).equals(bytes.subarray(0,size)))
      throw Error('Unexpected staged data. Keep both copies.')
    file.append(bytes.subarray(size))
  })
  const fd = openPrivate(path,fs.constants.O_RDWR)
  try {
    const info = fs.fstatSync(fd,{bigint:true})
    const size = Number(info.size)
    if (!info.isFile() || info.uid !== BigInt(process.getuid()) || info.nlink !== 1n ||
        (info.mode & 0o7777n) !== 0o600n || size > bytes.length ||
        !readInto(fd,Buffer.alloc(size)).equals(bytes.subarray(0,size)))
      throw Error('Unexpected staged data. Keep both copies.')
    const link = fs.lstatSync(path,{bigint:true})
    if (info.ino !== link.ino || info.dev !== link.dev || info.ctimeNs !== link.ctimeNs)
      throw Error('Staging file changed.')
    for (let at = size; at < bytes.length;) {
      const count = fs.writeSync(fd,bytes,at,bytes.length-at,at)
      if (!count) throw Error('Incomplete staged file.')
      at += count
    }
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

function readInto(fd, bytes, at = 0) {
  if (windows) return fd.read(bytes, at)
  for (let offset = 0; offset < bytes.length;) {
    const count = fs.readSync(fd, bytes, offset, bytes.length - offset, at + offset)
    if (!count) throw Error('Storage file truncated')
    offset += count
  }
  return bytes
}

function inspectPrivate(path, limit, read, sync = false) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw RangeError('Invalid file limit')
  if (windows) return windowsPrivate(path, sync ? 'sync' : 'read', (file, size, info) => {
    if (size > limit) throw Error('Unsafe or oversized storage file')
    return read(file, size, info)
  })
  const fd = openPrivate(path, fs.constants.O_RDONLY)
  try {
    const info = fs.fstatSync(fd, {bigint: true})
    if (!info.isFile() || info.size > limit || info.uid !== BigInt(process.getuid()) ||
        info.nlink !== 1n || (info.mode & 0o077n)) throw Error('Unsafe or oversized storage file')
    const result = read(fd, Number(info.size), info)
    if (sync) fs.fsyncSync(fd)
    const after = fs.lstatSync(path, {bigint: true})
    if (after.dev !== info.dev || after.ino !== info.ino || after.ctimeNs !== info.ctimeNs ||
        after.size !== info.size) throw Error('Storage file changed during read')
    return result
  } finally { fs.closeSync(fd) }
}

export function readPrivate(path, limit, {sync = false} = {}) {
  return inspectPrivate(path, limit, (fd, size) => readInto(fd, Buffer.alloc(size)), sync)
}

// Retain the identity of the handle that supplied the caller's revision.
export function readWindowsRecord(path, limit, {sync = false} = {}) {
  if (!windows) throw Error('Expected Windows storage.')
  return inspectPrivate(path, limit, (file, size, info) => ({info, bytes:file.read(Buffer.alloc(size))}), sync)
}

function verifyBytes(file, bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.buffer instanceof SharedArrayBuffer ||
      file.info.size !== BigInt(bytes.length) || !file.read(Buffer.alloc(bytes.length)).equals(bytes))
    throw Object.assign(Error('Publication contents changed.'), {code:'ESTALE'})
}

// Pass null only for exclusive creation. Existing records require both the
// original file identity and the complete encoded revision, including its hash.
export function publishWindowsFile(lock, source, target, bytes, expected) {
  return publishWindows(lock, source, target, expected, 'stage', file => verifyBytes(file, bytes))
}

// The generation owner checks every constituent file under the directory pin.
export function publishWindowsDirectory(lock, source, target, verify) {
  return publishWindows(lock, source, target, null, 'stageDirectory', () => {
    if (verify(source) !== true) throw Error('Unverified staged directory.')
  })
}

function publishWindows(lock, source, target, expected, mode, verify) {
  lock.assertHeld()
  const stage = openWindowsFile(source, mode)
  let destination
  try {
    destination = openWindowsFile(target, expected === null ? 'newTarget' : 'replaceTarget')
    verify(stage)
    if (expected !== null) {
      if (!isDeepStrictEqual(destination.info, expected?.info))
        throw Object.assign(Error('Publication target changed.'), {code:'ESTALE'})
      verifyBytes(destination, expected.bytes)
    }
    lock.assertHeld()
    stage.publish(destination)
    try { lock.assertHeld() }
    catch (cause) {
      throw Object.assign(Error('Published file is unconfirmed.', {cause}), {code:'EUNCERTAIN'})
    }
  } finally {
    destination?.close()
    stage.close()
  }
}

// Inventory can include many generations and managed ROMs. Hash each file
// through the same bounded, non-following descriptor used by private reads.
export function hashPrivate(path, limit) {
  return hashPrivateFile(path, limit).digest
}

// Keep the identity of the descriptor that actually supplied the digest.
export function hashPrivateFile(path, limit, {sync = false} = {}) {
  return inspectPrivate(path, limit, (fd, size, info) => {
    const hash = createHash('sha256')
    const block = Buffer.alloc(Math.min(size, 64 * 1024))
    for (let at = 0; at < size; at += block.length)
      hash.update(readInto(fd, block.subarray(0, size - at), at))
    if (windows) return {platform:'win32', path:info.path, owner:info.owner,
      volume:String(info.dev), fileId:info.ino, digest:hash.digest('hex')}
    return {path, owner:Number(info.uid), device:String(info.dev), inode:String(info.ino), digest:hash.digest('hex')}
  }, sync)
}

// A raw backup may contain damaged files. Never decode them, use their
// contents as paths, or allocate a payload-sized buffer for the transfer.
export function archivePrivate(source, target, limit, verify = false) {
  return inspectPrivate(source, limit, (input, size) => {
    function transfer(output, length) {
      if (verify && length !== size) throw Error('Backup length changed.')
      const hash = createHash('sha256')
      const buffer = Buffer.alloc(Math.min(size, 64 * 1024))
      const check = verify && Buffer.alloc(buffer.length)
      for (let at = 0; at < size; at += buffer.length) {
        const chunk = readInto(input, buffer.subarray(0, size - at), at)
        hash.update(chunk)
        if (!verify) writeBytes(output, chunk)
        else if (!chunk.equals(readInto(output, check.subarray(0, chunk.length), at)))
          throw Error('Backup verification failed.')
      }
      return {size, hash:hash.digest('hex')}
    }
    return verify ? inspectPrivate(target, size, transfer) : createPrivate(target, transfer)
  })
}

export function checkPrivateDirectory(dir) {
  if (windows) return windowsPrivate(dir, 'directory', () => {})
  const info = fs.lstatSync(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) ||
      fs.realpathSync(dir) !== dir) throw Error('Unsafe storage directory')
}

export function createPrivateDirectory(dir) {
  if (windows) return windowsPrivate(dir, 'mkdir', () => {})
  fs.mkdirSync(dir, {mode:0o700})
}
