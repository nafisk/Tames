import childProcess from 'node:child_process'
import {join} from 'node:path'
import {home} from '../session.mjs'
import {lockMigration} from './lock.mjs'

const probe = join(import.meta.dirname, '..', '.native', 'legacy-owner')

// Neither PID files nor the process table alone exclude a new v1 open.
// Repeat this check under the migration lock after fencing a game.
function scan() {
  return childProcess.spawnSync(probe, [], {
    env: {}, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8'
  })
}

function requireStopped() {
  // Node can be between fork and exec while the process list is read.
  // A new complete scan must succeed. Never reuse a partial result.
  let result = scan()
  for (let remaining = 2; remaining && !result.error && result.status === 2 &&
       result.stdout === ''; --remaining) result = scan()
  if (result.error || result.status !== 0 || typeof result.stdout !== 'string' ||
      !/^(?:[1-9]\d{0,9}\n)?$/.test(result.stdout) || Number(result.stdout) > 2147483647) {
    throw Object.assign(Error('Could not verify legacy ownership. Keep saves closed and check the installation.'),
      {code: 'EUNCERTAIN'})
  }
  if (result.stdout) {
    const pid = Number(result.stdout)
    throw Object.assign(Error('Close the old Tames or TermGBA player before migrating (PID ' + pid + ').'),
      {code: 'EBUSY', owner: pid})
  }
}

export function beginMigration(root = home) {
  const lock = lockMigration(root)
  function recheck() {
    lock.assertHeld()
    requireStopped()
    lock.assertHeld()
  }
  try {
    recheck()
    return {dir: lock.dir, recheck, close: lock.close}
  } catch (error) {
    lock.close()
    throw error
  }
}
