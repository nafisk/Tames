import {join} from 'node:path'
import {isMainThread} from 'node:worker_threads'

// The bootstrap installs the pinned library once. Identity can only read it.
let library

export function installFileService(image) {
  if (library || process.platform !== 'win32' || !isMainThread || process.permission ||
      process.execPath !== join(import.meta.dirname,'../../node.exe') ||
      process.argv[1] !== join(import.meta.dirname,'../../terminal.mjs') || process.send || process.channel || process.connected)
    throw Error('Invalid Windows file service entry.')
  Object.freeze(image.functions)
  library = image
}

export function verifiedWindowsFiles() {
  return library?.functions
}
