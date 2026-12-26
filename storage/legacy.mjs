import childProcess from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {home} from '../session.mjs'
import {lockMigration} from './lock.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from './files.mjs'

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

export function personalDigest({system, digest}) {
  if (system !== 'gba' || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
    throw Error('Expected a personal GBA identity')
  return digest
}

const marker = 'format.json'
const format = digest => Buffer.from(JSON.stringify({format: 'tames', version: 1, digest}))

export function verifyBarrier(dir, game) {
  const digest = personalDigest(game)
  const path = join(dir, digest + '.json.pid')
  const bytes = format(digest)
  checkPrivateDirectory(path)
  const names = fs.readdirSync(path)
  if (names.length !== 1 || names[0] !== marker ||
      !readPrivate(join(path, marker), bytes.length, {sync: true}).equals(bytes))
    throw Error('Unrecognized migration marker. Preserve the originals for inspection.')
}

function installBarrier(lock, game, recheck) {
  const digest = personalDigest(game)
  const path = join(lock.dir, digest + '.json.pid')
  recheck()
  const existing = fs.lstatSync(path, {throwIfNoEntry: false})
  if (existing && !existing.isDirectory())
    throw Error('An old session marker exists. Close older players or use offline migration.')
  if (!existing) {
    const stage = fs.mkdtempSync(join(lock.dir, '.format-'))
    try {
      writeNew(join(stage, marker), format(digest))
      syncDirectory(stage)
      lock.assertHeld()
      renameExclusive(stage, path)
    } catch (error) {
      // Never clean up the destination, even if publication is uncertain.
      fs.rmSync(stage, {recursive: true, force: true})
      throw error
    }
  }
  // A retry must verify the entire installed marker and repeat the syncs.
  // Normal startup never removes an old PID, even one that looks stale.
  verifyBarrier(lock.dir, game)
  syncDirectory(path)
  syncDirectory(lock.dir)
  recheck()
  verifyBarrier(lock.dir, game)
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
    return {dir: lock.dir, recheck, fence: game => installBarrier(lock, game, recheck), close: lock.close}
  } catch (error) {
    lock.close()
    throw error
  }
}
