import fs from 'node:fs'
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

export function writeNew(path, bytes) {
  const fd = fs.openSync(path, safe | fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600)
  try {
    fs.writeFileSync(fd, bytes)
    fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

export function readPrivate(path, limit, {sync = false} = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw RangeError('Invalid file limit')
  const fd = fs.openSync(path, safe | fs.constants.O_RDONLY)
  try {
    const info = fs.fstatSync(fd, {bigint: true})
    if (!info.isFile() || info.size > limit || info.uid !== BigInt(process.getuid()) ||
        info.nlink !== 1n || (info.mode & 0o077n)) throw Error('Unsafe or oversized storage file')
    const bytes = Buffer.alloc(Number(info.size))
    for (let offset = 0; offset < bytes.length;) {
      const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!count) throw Error('Storage file truncated')
      offset += count
    }
    if (sync) fs.fsyncSync(fd)
    const after = fs.lstatSync(path, {bigint: true})
    if (after.dev !== info.dev || after.ino !== info.ino || after.ctimeNs !== info.ctimeNs ||
        after.size !== info.size) throw Error('Storage file changed during read')
    return bytes
  } finally { fs.closeSync(fd) }
}

export function checkPrivateDirectory(dir) {
  const info = fs.lstatSync(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || (info.mode & 0o077) ||
      fs.realpathSync(dir) !== dir) throw Error('Unsafe storage directory')
}
