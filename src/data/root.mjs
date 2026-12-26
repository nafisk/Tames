import {homedir} from 'node:os'
import {join} from 'node:path'

// Use one directory for both launchers so existing checkpoints and locks stay visible.
export function storageRoot(env = process.env) {
  return env.TAMES_HOME || env.TERMGBA_HOME ||
    join(env.HOME || homedir(), 'Library', 'Application Support', 'termgba')
}
export const home = storageRoot()
