import fs from 'node:fs'
import {dirname, resolve} from 'node:path'
import {isDeepStrictEqual as equal} from 'node:util'
import {hashPrivateFile, syncDirectory} from '../files.mjs'
import {lockGuard} from '../lock.mjs'
import {gameKey, peekCatalogV2, recoverImportCatalog} from './catalog.mjs'
import {importFileInfo as stat, readImportIntent, windowsImportProof} from './import-intent.mjs'

const windows = process.platform === 'win32'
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
  const {key, operation, path, stage, existed, identity, phase, prior, revision} = intent
  const limit = journal.profile.maxBytes
  const row = data => data.entries.find(entry => gameKey(entry.game) === key) ?? null
  const guard = heldCatalog ?? lockGuard(lease,'catalog',true)

  function current() {
    guard.assertHeld()
    journal.current()
  }
  function verify(file) {
    current()
    requireEvidence(phase === 'ready' && equal(hashPrivateFile(file,limit,{sync:windows}),{...identity,path:file}))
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
    const name = path => windows ? resolve(path).toLowerCase() : resolve(path)
    requireEvidence(identity && !data.entries.some(entry => entry.path && name(entry.path) === name(file)))
    // Never infer ownership from a matching digest or a name.
    const original = stat(file)
    if (windows) requireEvidence(original && equal(windowsImportProof(original,identity.digest),{...identity,path:file}))
    else requireEvidence(original?.isFile() && original.uid === BigInt(process.getuid()) && original.nlink === 1n &&
      !(original.mode & 0o077n) && String(original.dev) === identity.device && String(original.ino) === identity.inode)
    if (phase === 'ready') verify(file)
    else {
      requireEvidence(phase === 'writing' && file === stage)
      // A crash can leave an empty stage or the completed single write.
      if (windows && original.size) requireEvidence(equal(hashPrivateFile(file,limit),identity))
    }
    requireEvidence(equal(peekCatalogV2(lease.dir,{registry:lease.registry}),data))
    current()
    const now = stat(file)
    requireEvidence(windows ? equal(now,original) :
      now && now.dev === original.dev && now.ino === original.ino && now.ctimeNs === original.ctimeNs)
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
    if (!windows) {
      syncDirectory(dirname(path))
      syncDirectory(lease.dir)
    }
    requireEvidence(equal(peekCatalogV2(lease.dir,{registry:lease.registry}),data))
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
