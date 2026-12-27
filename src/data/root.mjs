import {homedir} from 'node:os'
import {lstatSync, readdirSync} from 'node:fs'
import {join} from 'node:path'

// Use one directory for both launchers so existing checkpoints and locks stay visible.
export function storageRoot(env = process.env) {
  return env.TAMES_HOME || env.TERMGBA_HOME ||
    join(env.HOME || homedir(), 'Library', 'Application Support', 'termgba')
}
export const home = storageRoot()

// This is a startup hint only. The writer inventories the root again under
// the upgrade lock before it creates a catalog or preserves existing data.
export function freshRoot(dir) {
  const stat = lstatSync(dir,{throwIfNoEntry:false})
  if (!stat) return true
  if (!stat.isDirectory() || lstatSync(join(dir,'format.json'),{throwIfNoEntry:false})) return false
  return readdirSync(dir).every(name => name === 'upgrade.lock')
}

// A marker alone is insufficient. The owner also validates its recorded
// guard identities before admission and at publication boundaries.
export function preparedRoot(dir, verify) {
  const present = name => !!lstatSync(join(dir,name), {throwIfNoEntry:false})
  return !present('upgrade.json') && !present('.upgrade-next') &&
    present('format.json') && verify(dir) === true
}
