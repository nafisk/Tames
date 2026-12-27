import {homedir} from 'node:os'
import {lstatSync} from 'node:fs'
import {join} from 'node:path'

// Use one directory for both launchers so existing checkpoints and locks stay visible.
export function storageRoot(env = process.env) {
  return env.TAMES_HOME || env.TERMGBA_HOME ||
    join(env.HOME || homedir(), 'Library', 'Application Support', 'termgba')
}
export const home = storageRoot()

// A marker alone is insufficient. The owner also validates its recorded
// guard identities before admission and at publication boundaries.
export function preparedRoot(dir, verify) {
  const present = name => !!lstatSync(join(dir,name), {throwIfNoEntry:false})
  return !present('upgrade.json') && !present('.upgrade-next') &&
    present('format.json') && verify(dir) === true
}
