import fs from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checkGame, checksum} from '../../contracts/records.mjs'
import {archivePrivate, createPrivate, hashPrivateFile, readPrivate, renameExclusive,
  syncDirectory} from '../files.mjs'
import {lockGame} from '../lock.mjs'
import {gameKey, peekCatalog, peekCatalogV2} from '../library/catalog.mjs'
import {encodeCatalogV1, encodeCatalogV2} from '../library/catalog-records.mjs'
import {inspectIndexes, inspectIndexesV2, verifyReferences} from '../storage/index.mjs'
import {indexV1Codec, indexV2Codec} from '../storage/schema.mjs'
import {claimReleasedSource, inventoryTree, releasedProfiles} from './inventory.mjs'
import {copyLease} from './lease.mjs'
import {copyMarker, formatVersion, verifyFormat} from './replay.mjs'
import {rollbackSource} from './snapshot.mjs'

const catalogs = ['library.json','library.backup.json']
const guards = ['migration.lock','settings.lock','catalog.lock']
const options = {registry:releasedProfiles}
const changed = () => { throw Error('Storage changed while copying. Keep the original home.') }

function destinationPath(destination, protectedRoots) {
  const path = resolve(destination)
  const parent = fs.realpathSync(dirname(path))
  const target = join(parent,basename(path))
  if (!basename(path) || fs.lstatSync(target,{throwIfNoEntry:false}))
    throw Error('Choose a new destination.')
  // Compare identities as well as resolving aliases, including on volumes
  // where different case or Unicode spellings can refer to the same folder.
  const roots = protectedRoots.map(root => fs.statSync(root,{bigint:true}))
  for (let dir = parent; ; dir = dirname(dir)) {
    const stat = fs.lstatSync(dir,{bigint:true})
    if (!stat.isDirectory() || roots.some(root => root.dev === stat.dev && root.ino === stat.ino))
      throw Error('Choose a destination outside protected storage.')
    if (dirname(dir) === dir) break
  }
  return target
}

// Only a canonical game file moves. Linked originals need never be opened,
// and a legacy path without ownership evidence stays unproven.
function localRom(source, game, path) {
  if (!releasedProfiles.has(game.system)) return
  const name = join('roms',game.system,game.digest+releasedProfiles.profile(game.system).extension)
  if (path === join(source,name)) return name
}

function stageHome(root, stage, target, source) {
  const {dir:bytesRoot = root,entries,stores,catalog,legacy} = source
  const codec = legacy ? indexV1Codec : indexV2Codec
  const expected = new Map()
  const indexes = new Map()
  const sessions = new Set()
  for (const {game} of stores) {
    const dir = 'games/'+gameKey(game)
    sessions.add(dir+'/session.lock')
    for (const file of ['game.json','game.previous.json']) indexes.set(dir+'/'+file,game)
  }

  function write(name, bytes) {
    createPrivate(join(stage,name),fd => {
      fs.writeFileSync(fd,bytes)
      if (!legacy && guards.includes(name)) fs.fchmodSync(fd,0o400)
    })
    expected.set(name,checksum(bytes))
  }

  // Capture the new identities before filling the tree. Delay installing
  // the marker until every file has been written.
  const directories = []
  const files = []
  for (const item of entries) {
    const {name,dir} = item
    if (name === 'rollback' || name.startsWith('rollback/') || name === 'format.json' ||
        name === 'recents.json' || catalogs.includes(name)) continue
    if (/^\.(rollback|format|recents)-/.test(basename(name)))
      throw Error('Finish the pending operation before copying.')
    if (dir) {
      const path = join(stage,name)
      if (name) fs.mkdirSync(path,{mode:0o700})
      directories.push(path)
      expected.set(name,null)
    } else if (guards.includes(name) || name === 'upgrade.lock' || sessions.has(name)) {
      write(name,Buffer.from(name === 'catalog.lock' ? '1' : ''))
    } else files.push(item)
  }

  // A v1 seal deliberately omits ROMs. Only a canonical location in the
  // sealed records and independent matching content can fill that gap.
  function relocate(game, record) {
    const name = localRom(root,game,record?.path)
    if (!name) return
    if (legacy && !expected.has(name)) {
      const profile = releasedProfiles.profile(game.system)
      const bytes = readPrivate(source.archivedRoms.get(name) ?? join(root,name),profile.maxBytes)
      checkGame(profile.identify(bytes),game)
      for (const folder of ['roms',dirname(name)]) if (!expected.has(folder)) {
        const path = join(stage,folder)
        fs.mkdirSync(path,{mode:0o700})
        directories.push(path)
        expected.set(folder,null)
      }
      write(name,bytes)
    }
    record.path = join(target,name)
    return name
  }

  const marker = !legacy && copyMarker(inventoryTree(stage))
  for (const {name,size,hash} of files) {
    if (indexes.has(name)) {
      const game = indexes.get(name)
      const bytes = readPrivate(join(bytesRoot,name),size)
      if (checksum(bytes) !== hash) changed()
      const index = codec.decode(bytes,game)
      relocate(game,index.activity)
      write(name,codec.encode(index))
    } else {
      if (archivePrivate(join(bytesRoot,name),join(stage,name),size).hash !== hash) changed()
      expected.set(name,hash)
    }
  }

  for (const row of catalog.entries) {
    const name = relocate(row.game,row)
    if (row.managedCopy) {
      if (!name) changed()
      const proof = hashPrivateFile(join(stage,name),releasedProfiles.profile(row.game.system).maxBytes)
      if (proof.digest !== row.game.digest) changed()
      row.managedCopy = {...proof,path:row.path}
    }
  }
  const bytes = legacy ? encodeCatalogV1(catalog) : encodeCatalogV2(catalog,options)
  for (const name of catalogs) write(name,bytes)
  if (marker) write('format.json',marker)
  for (const path of directories.reverse()) syncDirectory(path)
  return expected
}

function verifyStaged(stage, target, expected, {catalog,stores,legacy,dir:seal}) {
  const staged = inventoryTree(stage)
  if (staged.length !== expected.size) changed()
  const verified = new Map()
  for (const item of staged) {
    const {name,dir,mode,hash} = item
    if (expected.get(name) !== (dir ? null : hash) ||
        mode !== (dir ? 0o700 : !legacy && guards.includes(name) ? 0o400 : 0o600)) changed()
    verified.set(name,item)
  }
  if (!isDeepStrictEqual(legacy ? peekCatalog(stage) : peekCatalogV2(stage,options),catalog)) changed()
  for (const {game,path,managedCopy} of catalog.entries) {
    const name = localRom(target,game,path)
    if (!name) continue
    const file = verified.get(name)
    if (file?.hash !== game.digest || managedCopy && (file.uid !== managedCopy.owner ||
        file.dev !== managedCopy.device || file.ino !== managedCopy.inode)) changed()
  }
  for (const {game} of stores) {
    const dir = join(stage,'games',gameKey(game))
    if (!seal) {
      inspectIndexesV2(dir,game)
      continue
    }
    // The live locks cover newer indexes. Check both historical revisions
    // and their pinned generations against the independent staged bytes.
    const lock = lockGame(game,stage,undefined,true)
    try {
      const pair = legacy ? inspectIndexes(dir,game) : inspectIndexesV2(dir,game)
      if (legacy && (pair.journal || !pair.empty && !pair.paired)) changed()
      for (const copy of [pair?.current,pair?.previous]) {
        const index = legacy ? copy?.index : copy
        if (!index) continue
        const name = localRom(target,game,index.activity?.path)
        if (name && verified.get(name)?.hash !== game.digest) changed()
        verifyReferences(lock,index)
      }
    } finally { lock.close() }
  }
  if (!legacy) verifyFormat(stage)
}

export function copyHome(root, destination, options) {
  return materialize(root,destination,options)
}

export function copyRollbackHome(root, game, destination, options) {
  checkGame(game)
  if (game.system !== 'gba') throw Error('Expected a GBA game.')
  return materialize(root,destination,options,game)
}

function materialize(root, destination, {protectedRoots = [],originFormat} = {}, game) {
  const lease = copyLease(root)
  try {
    const target = destinationPath(destination,[lease.dir,...protectedRoots])
    let version
    const live = claimReleasedSource(lease,dir => {
      version = formatVersion(dir)
      return true
    })
    const source = game ? rollbackSource(lease.dir,live.entries,version,originFormat) : live
    if (game && !source.entries.some(item => item.name === 'games/'+gameKey(game)+'/game.json'))
      throw Error('No sealed save for this game.')
    const parent = dirname(target)
    const stage = fs.mkdtempSync(join(parent,'.tames-copy-'))
    const original = fs.lstatSync(stage,{bigint:true})
    function owned() {
      const stat = fs.lstatSync(stage,{bigint:true,throwIfNoEntry:false})
      return stat?.isDirectory() && stat.dev === original.dev && stat.ino === original.ino &&
        fs.realpathSync(stage) === stage
    }
    let published = false
    try {
      const expected = stageHome(lease.dir,stage,target,source)
      if (!isDeepStrictEqual(inventoryTree(lease.dir),live.entries)) changed()
      verifyStaged(stage,target,expected,source)
      for (const lock of [...live.sessions.values(),...Object.values(live.guards)]) lock.assertHeld()
      if (!owned()) changed()
      renameExclusive(stage,target)
      published = true
      syncDirectory(parent)
      if (!source.legacy) verifyFormat(target)
      return target
    } catch (cause) {
      if (published) throw Object.assign(Error('Copy is unconfirmed. Inspect the new home.'),
        {code:'EUNCERTAIN',destination:target,cause})
      if (owned()) fs.rmSync(stage,{recursive:true})
      throw cause
    }
  } finally { lease.close() }
}
