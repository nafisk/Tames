import fs from 'node:fs'
import {createHash} from 'node:crypto'
import {isAbsolute} from 'node:path'
import {O_NOFOLLOW_ANY} from './lock.mjs'

// Darwin <sys/fcntl.h> and <stdio.h>. All internal paths start from a
// canonical data root so O_NOFOLLOW_ANY can reject links in any component.
const safe = O_NOFOLLOW_ANY | fs.constants.O_NONBLOCK
const RENAME_EXCL = 0x00000004
let system

export function renameExclusive(source, target) {
  // Browsing profiles and evaluating actions need no native handles.
  system ??= process.getBuiltinModule('node:ffi').dlopen('/usr/lib/libSystem.B.dylib', {
    renamex_np: {arguments: ['buffer', 'buffer', 'uint32'], return: 'int32'}
  })
  const path = name => {
    if (!isAbsolute(name) || name.includes('\0')) throw Error('Invalid storage path')
    return Buffer.from(name + '\0')
  }
  if (system.functions.renamex_np(path(source), path(target), RENAME_EXCL) !== 0)
    throw Error('Could not install the new copy exclusively. Check for an existing file and available space.')
}

export function syncDirectory(dir) {
  const fd = fs.openSync(dir, safe | fs.constants.O_DIRECTORY | fs.constants.O_RDONLY)
  try { fs.fsyncSync(fd) }
  finally { fs.closeSync(fd) }
}

export function createPrivate(path, write) {
  const fd = fs.openSync(path, safe | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
  try {
    const result = write(fd)
    fs.fsyncSync(fd)
    return result
  } finally { fs.closeSync(fd) }
}

export function writeNew(path, bytes) {
  createPrivate(path, fd => fs.writeFileSync(fd, bytes))
}

// The caller proves this path belongs to the operation's private stage.
// Continue a short write only on the same descriptor and an exact prefix.
export function finishStaged(path, bytes) {
  const fd = fs.openSync(path,safe | fs.constants.O_RDWR)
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
  for (let offset = 0; offset < bytes.length;) {
    const count = fs.readSync(fd, bytes, offset, bytes.length - offset, at + offset)
    if (!count) throw Error('Storage file truncated')
    offset += count
  }
  return bytes
}

function inspectPrivate(path, limit, read, sync = false) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw RangeError('Invalid file limit')
  const fd = fs.openSync(path, safe | fs.constants.O_RDONLY)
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
        if (!verify) fs.writeFileSync(output, chunk)
        else if (!chunk.equals(readInto(output, check.subarray(0, chunk.length), at)))
          throw Error('Backup verification failed.')
      }
      return {size, hash:hash.digest('hex')}
    }
    return verify ? inspectPrivate(target, size, transfer) : createPrivate(target, transfer)
  })
}

export function checkPrivateDirectory(dir) {
  const info = fs.lstatSync(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) ||
      fs.realpathSync(dir) !== dir) throw Error('Unsafe storage directory')
}
