import fs from 'node:fs'
import {dirname, resolve} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'
import {v2Registry} from '../../systems/registry.mjs'
import {hashPrivateFile, syncDirectory} from '../files.mjs'
import {lockGuard} from '../lock.mjs'
import {gameKey, peekCatalogV2, recoverImportCatalog} from './catalog.mjs'
import {readImportIntent} from './import-intent.mjs'

const stat = path => fs.lstatSync(path,{bigint:true,throwIfNoEntry:false})
function requireEvidence(ok) {
  if (!ok) throw Object.assign(Error('Import evidence changed. Keep the files for recovery.'),{code:'ERECOVERY'})
}

// The game lock is already held. A surviving catalog decision commits the
// import. Without one, only a proven private stage or new rename can go.
export function reconcileImport(lease, lock, saved, heldCatalog, expected) {
  const journal = readImportIntent(lease,lock)
  if (expected) requireEvidence(journal)
  if (!journal) return
  const {record:intent} = journal
  const {key, game, operation, path, stage, existed, identity, phase, prior, revision} = intent
  const limit = v2Registry.profile(game.system).maxBytes
  const row = data => data.entries.find(entry => gameKey(entry.game) === key) ?? null
  const guard = heldCatalog ?? lockGuard(lease,'catalog',true)

  function current() {
    guard.assertHeld()
    journal.current()
  }
  function verify(file) {
    current()
    requireEvidence(phase === 'ready' && equal(hashPrivateFile(file,limit),{...identity,path:file}))
    current()
  }
  function committed(data) {
    const entry = row(data)
    const proof = existed ? prior?.managedCopy ?? null : {...identity,path}
    const later = data.revision > revision + 1
    requireEvidence(data.revision > revision && entry?.importId === operation &&
      (later || !entry.hidden && entry.visibility === (prior && !prior.hidden ? prior.visibility : revision + 1)) &&
      entry.path === path && equal(entry.managedCopy,proof) && !stat(stage))
    verify(path)
  }
  function discard(file, data) {
    requireEvidence(identity && !data.entries.some(entry => entry.path && resolve(entry.path) === file))
    // Never infer ownership from a matching digest or a name.
    const original = stat(file)
    requireEvidence(original?.isFile() && original.uid === BigInt(process.getuid()) && original.nlink === 1n &&
      !(original.mode & 0o077n) && String(original.dev) === identity.device && String(original.ino) === identity.inode)
    if (phase === 'ready') verify(file)
    else requireEvidence(phase === 'writing' && file === stage)
    requireEvidence(equal(peekCatalogV2(lease.dir),data))
    current()
    const now = stat(file)
    requireEvidence(now && now.dev === original.dev && now.ino === original.ino && now.ctimeNs === original.ctimeNs)
    fs.unlinkSync(file)
  }
  try {
    current()
    const data = recoverImportCatalog(guard,intent,committed,expected)
    const entry = row(data)
    if (entry?.importId !== operation) {
      requireEvidence(!expected)
      requireEvidence(data.revision >= revision && equal(entry,prior) &&
        !data.entries.some(other => other.importId === operation))
      const staged = stat(stage), installed = stat(path)
      if (existed) {
        requireEvidence(!staged && installed)
        if (phase === 'ready') verify(path)
      } else if (staged) {
        requireEvidence(!installed)
        discard(stage,data)
      } else if (installed) {
        if (saved(path)) verify(path)
        else discard(path,data)
      }
    }
    // Retry a possibly interrupted directory sync even when the previous
    // attempt already removed the file or published both mirrors.
    syncDirectory(dirname(path))
    syncDirectory(lease.dir)
    requireEvidence(equal(peekCatalogV2(lease.dir),data))
    if (entry?.importId === operation) committed(data)
    current()
    journal.retire()
  } catch (cause) {
    if (cause.code === 'EBUSY' || cause.code === 'ERECOVERY') throw cause
    throw Object.assign(Error('Cannot verify the interrupted import.',{cause}),{code:'ERECOVERY'})
  } finally {
    if (!heldCatalog) guard.close()
  }
}
