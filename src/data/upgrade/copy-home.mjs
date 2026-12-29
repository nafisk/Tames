import fs from 'node:fs'
import {basename, dirname, join, resolve} from 'node:path'
import {isDeepStrictEqual} from 'node:util'
import {checksum} from '../../contracts/records.mjs'
import {archivePrivate, createPrivate, hashPrivateFile, readPrivate, renameExclusive,
  syncDirectory} from '../files.mjs'
import {gameKey, peekCatalogV2} from '../library/catalog.mjs'
import {encodeCatalogV2} from '../library/catalog-records.mjs'
import {inspectIndexesV2} from '../storage/index.mjs'
import {indexV2Codec} from '../storage/schema.mjs'
import {claimReleasedSource, inventoryTree, releasedProfiles} from './inventory.mjs'
import {copyLease} from './lease.mjs'
import {copyMarker, formatVersion, verifyFormat} from './replay.mjs'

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

function stageHome(source, stage, target, {entries,stores,catalog}) {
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
      if (guards.includes(name)) fs.fchmodSync(fd,0o400)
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
  const marker = copyMarker(inventoryTree(stage))
  for (const {name,size,hash} of files) {
    if (indexes.has(name)) {
      const game = indexes.get(name)
      const bytes = readPrivate(join(source,name),size)
      if (checksum(bytes) !== hash) changed()
      const index = indexV2Codec.decode(bytes,game)
      const rom = localRom(source,game,index.activity?.path)
      if (rom) index.activity.path = join(target,rom)
      write(name,indexV2Codec.encode(index))
    } else {
      if (archivePrivate(join(source,name),join(stage,name),size).hash !== hash) changed()
      expected.set(name,hash)
    }
  }

  for (const row of catalog.entries) {
    const name = localRom(source,row.game,row.path)
    if (!name) continue
    row.path = join(target,name)
    if (row.managedCopy) {
      const proof = hashPrivateFile(join(stage,name),releasedProfiles.profile(row.game.system).maxBytes)
      if (proof.digest !== row.game.digest) changed()
      row.managedCopy = {...proof,path:row.path}
    }
  }
  const bytes = encodeCatalogV2(catalog,options)
  for (const name of catalogs) write(name,bytes)
  write('format.json',marker)
  for (const path of directories.reverse()) syncDirectory(path)
  if (!isDeepStrictEqual(inventoryTree(source),entries)) changed()
  verifyStaged(stage,target,expected,catalog,stores)
}

function verifyStaged(stage, target, expected, catalog, stores) {
  // Source references have been verified under their game locks. Require
  // identical generation bytes, including those pinned by previous indexes.
  const staged = inventoryTree(stage)
  if (staged.length !== expected.size) changed()
  const verified = new Map()
  for (const item of staged) {
    const {name,dir,mode,hash} = item
    if (expected.get(name) !== (dir ? null : hash) ||
        mode !== (dir ? 0o700 : guards.includes(name) ? 0o400 : 0o600)) changed()
    verified.set(name,item)
  }
  if (!isDeepStrictEqual(peekCatalogV2(stage,options),catalog)) changed()
  for (const {game,path,managedCopy} of catalog.entries) {
    const name = localRom(target,game,path)
    if (!name) continue
    const file = verified.get(name)
    if (file?.hash !== game.digest || managedCopy && (file.uid !== managedCopy.owner ||
        file.dev !== managedCopy.device || file.ino !== managedCopy.inode)) changed()
  }
  for (const {game} of stores) inspectIndexesV2(join(stage,'games',gameKey(game)),game)
  verifyFormat(stage)
}

export function copyHome(root, destination, {protectedRoots = []} = {}) {
  const lease = copyLease(root)
  try {
    const target = destinationPath(destination,[lease.dir,...protectedRoots])
    const source = claimReleasedSource(lease,dir => [2,3].includes(formatVersion(dir)))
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
      stageHome(lease.dir,stage,target,source)
      for (const lock of [...source.sessions.values(),...Object.values(source.guards)]) lock.assertHeld()
      if (!owned()) changed()
      renameExclusive(stage,target)
      published = true
      syncDirectory(parent)
      verifyFormat(target)
      return target
    } catch (cause) {
      if (published) throw Object.assign(Error('Copy is unconfirmed. Inspect the new home.'),
        {code:'EUNCERTAIN',destination:target,cause})
      if (owned()) fs.rmSync(stage,{recursive:true})
      throw cause
    }
  } finally { lease.close() }
}
