import {homedir} from 'node:os'
import {lstatSync, readdirSync} from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {openWindowsFile} from '../systems/identity.mjs'

const windows = process.platform === 'win32'

// Use one directory for both launchers so existing checkpoints and locks stay visible.
export function storageRoot(env = process.env) {
  if (env.TAMES_HOME || env.TERMGBA_HOME) return env.TAMES_HOME || env.TERMGBA_HOME
  // The launcher supplies the current token's Known Folder. Do not resolve
  // aliases or normalize traversal before the checked component walk.
  if (windows) return env.LOCALAPPDATA && env.LOCALAPPDATA + '\\Tames'
  const user = env.HOME || homedir()
  if (process.platform === 'linux') {
    const data = isAbsolute(env.XDG_DATA_HOME || '') ? env.XDG_DATA_HOME : join(user, '.local', 'share')
    return join(data, 'tames')
  }
  return join(user, 'Library', 'Application Support', 'termgba')
}
export const home = storageRoot()

// The first lock distinguishes an interrupted Windows setup from Unix data.
export const windowsLocks = Object.freeze(['windows-upgrade.lock','migration.lock','settings.lock','catalog.lock'])

export function windowsGuardPrefix(names) {
  return names.size > 0 && names.size <= windowsLocks.length &&
    windowsLocks.slice(0,names.size).every(name => names.has(name))
}

// Enumerate only after pinning the whole path. Missing is a passive result.
export function windowsRoot(dir) {
  let folder
  try { folder = openWindowsFile(dir,'directory') }
  catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
  try {
    const names = new Set(readdirSync(dir))
    folder.check()
    return {names,info:folder.info}
  } finally { folder.close() }
}

// This is a startup hint only. The writer inventories the root again under
// the upgrade lock before it creates a catalog or preserves existing data.
export function freshRoot(dir) {
  if (windows) {
    const names = windowsRoot(dir)?.names
    return !names?.size || windowsGuardPrefix(names) ||
      !names.has('format.json') && (names.has('upgrade.json') || names.has('.upgrade-next'))
  }
  const stat = lstatSync(dir,{throwIfNoEntry:false})
  if (!stat) return true
  if (!stat.isDirectory() || lstatSync(join(dir,'format.json'),{throwIfNoEntry:false})) return false
  return readdirSync(dir).every(name => name === 'upgrade.lock')
}

// A marker alone is insufficient. The owner also validates its recorded
// guard identities before admission and at publication boundaries.
export function preparedRoot(dir, verify) {
  if (windows) {
    const names = windowsRoot(dir)?.names
    return !!names?.has('format.json') && !names.has('upgrade.json') && !names.has('.upgrade-next') &&
      !names.has('.format-next') && verify(dir) === true
  }
  const present = name => !!lstatSync(join(dir,name), {throwIfNoEntry:false})
  return !present('upgrade.json') && !present('.upgrade-next') && !present('.format-next') &&
    present('format.json') && verify(dir) === true
}
