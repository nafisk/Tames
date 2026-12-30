import {lstatSync, realpathSync} from 'node:fs'
import {join} from 'node:path'
import {lockGame, lockGuard, lockUpgrade, publicationPending} from '../lock.mjs'
import {checkPrivateDirectory, createPrivateDirectory, readPrivate} from '../files.mjs'
import {preparedRoot, windowsGuardPrefix, windowsLocks, windowsRoot} from '../root.mjs'
import {sessionParts} from '../session.mjs'
import {requireOlderPlayersStopped} from './legacy.mjs'

const order = ['migration','settings','catalog']
const windows = process.platform === 'win32'

// Admit one ordered set per lease. Acquire without waiting and unwind all
// partial acquisitions in reverse order, including on descriptor exhaustion.
function own(owner, exclusive, identity, verify) {
  const releases = []
  const sessions = new Map()
  const guards = {}
  let claimed = false
  function assertHeld() {
    owner.assertHeld()
    if (verify && !preparedRoot(owner.dir,verify)) throw Error('Storage preparation required.')
  }
  function close({abandon = false} = {}) {
    if (!abandon && releases.some(publicationPending)) throw Error('Save publication pending.')
    while (releases.length) releases.pop().close({abandon})
    owner.close()
  }
  function claim({games = [], locks = exclusive ? order : [], existing = false} = {}) {
    if (claimed) throw Error('Writer locks already requested.')
    claimed = true
    try {
      assertHeld()
      if (locks.some(name => !order.includes(name))) throw Error('Unknown writer lock.')
      if (exclusive && order.some(name => !locks.includes(name))) throw Error('Missing upgrade guard.')
      const sorted = new Map(games.map(game => [sessionParts(game).slice(1).join('/'), game]))
      if (sorted.size !== games.length) throw Error('Duplicate game lock.')
      for (const key of [...sorted.keys()].sort()) {
        const session = lockGame(sorted.get(key),owner.dir,lease,existing)
        releases.push(session)
        sessions.set(key,session)
      }
      // Before the first journal, take every existing guard in order and
      // verify it is still empty while pinned. Only then fill the suffix.
      const prefix = windows && exclusive && !existing ? windowsRoot(owner.dir).names : null
      if (prefix) {
        if (!windowsGuardPrefix(prefix)) throw Object.assign(Error('Unknown Windows preparation.'),{code:'ERECOVERY'})
        readPrivate(join(owner.dir,windowsLocks[0]),0)
      }
      for (const name of order) if (locks.includes(name)) {
        const lock = lockGuard(lease,name,existing || prefix?.has(name+'.lock'))
        releases.push(lock)
        if (prefix) readPrivate(join(owner.dir,name+'.lock'),0)
        guards[name] = lock
      }
      if (exclusive && !windows) requireOlderPlayersStopped()
      assertHeld()
      return {sessions,guards}
    } catch (error) {
      close()
      throw error
    }
  }
  const lease = Object.freeze({dir:owner.dir, exclusive, assertHeld, claim, close})
  try {
    if (identity && owner.identity() !== identity) throw Error('Upgrade lock changed.')
    if (exclusive && !windows) requireOlderPlayersStopped()
    assertHeld()
    return lease
  } catch (error) {
    close()
    throw error
  }
}

export function copyLease(root) {
  if (windows) throw Error('Unix storage copies are unavailable on Windows.')
  if (!lstatSync(root).isDirectory()) throw Error('Expected an existing storage directory.')
  const dir = realpathSync(root)
  checkPrivateDirectory(dir)
  return own(lockUpgrade(dir,true,true),true)
}

export function preparationLease(root) {
  if (windows) throw Error('Unix migration is unavailable on Windows.')
  return own(lockUpgrade(root,true),true)
}

// Never convert a held shared flock in place. A concurrent preparer may
// finish between acquisitions, so check again under the exclusive lease.
export async function writerLease(root, {verify,prepare}) {
  if (typeof verify !== 'function') throw Error('Missing root verifier.')
  let reopening = false
  if (windows) {
    let store = windowsRoot(root)
    if (prepare && !store) {
      try { createPrivateDirectory(root) }
      catch (error) {
        if (error.code !== 'EEXIST') throw error
        store = windowsRoot(root)
      }
    }
    reopening = !prepare || !!store?.names.size
  } else if (!lstatSync(join(root,'upgrade.lock'),{throwIfNoEntry:false})) {
    // A transitional importer can already have passed its catalog check.
    // Refuse it before creating a lock and again under the exclusive lease.
    requireOlderPlayersStopped()
  }
  const shared = lockUpgrade(root,false,reopening)
  const dir = shared.dir
  let identity
  try {
    identity = shared.identity()
    if (preparedRoot(dir,verify)) return own(shared,false,identity,verify)
  } catch (error) {
    shared.close()
    throw error
  }
  shared.close()
  if (!prepare) throw Error('Storage preparation required.')
  const exclusive = own(lockUpgrade(dir,true,true),true,identity)
  try {
    if (!preparedRoot(dir,verify)) await prepare(exclusive)
    exclusive.assertHeld()
  } finally { exclusive.close() }
  return own(lockUpgrade(dir,false,true),false,identity,verify)
}
