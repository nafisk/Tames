import fs from 'node:fs'
import {isDeepStrictEqual} from 'node:util'
import {crc32} from 'node:zlib'
import {timedCapture} from '../../contracts/snapshot.mjs'
import {decodePart, slotEvidence, verifyGeneration} from './read.mjs'
import {randomBytes} from 'node:crypto'
import {basename, dirname, join, resolve, sep} from 'node:path'
import {ownedGame} from '../lock.mjs'
import {openWindowsFile} from '../../systems/identity.mjs'
import {windowsRoot} from '../root.mjs'
import {checkGame, checkRef, checksum, filenames, fingerprintId, limits} from '../../contracts/records.mjs'
import {decodeRecord, encodeRecord, readGenerationPart} from './schema.mjs'
import {archivePrivate, checkPrivateDirectory, createPrivate, createPrivateDirectory, publishWindowsDirectory,
  publishWindowsFile, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {describeGeneration, ownCapture, prepareGenerationV2, readGeneration, stageGeneration} from './generation.mjs'
import {checkpointIndex, checkSavePicture, classifyIndexes, classifyIndexesV2, initializeIndex,
  ownedIndexesV2, verifyPortablePositionsV2} from './index.mjs'
import {adoptionIndexV2, commitTransition, recoverHistoryV2} from './transition.mjs'
import {canTravel} from '../../systems/cartridge.mjs'
import {validatePosition, verifyStateRom} from '../../systems/mgba/state.mjs'
import {v2Registry} from '../../systems/registry.mjs'

const windows = process.platform === 'win32'
const unavailable = (reason, details = {}) => ({
  verified: false, reason, actions: ['copy', 'cancel'], ...details
})

// Salvage just these two parts. A missing emulator state or frame must
// neither erase the surviving file nor make the whole generation playable.
function cartridgeManifest(lock, ref) {
  const game = ownedGame(lock)
  checkRef(ref)
  const record = readGenerationPart(lock.dir, ref.id, 'manifest')
  if (checksum(record) !== ref.hash) throw Error('Changed cartridge manifest.')
  return decodeRecord(record, 'manifest', game, ref.id)
}

export function cartridgeEvidence(lock, ref) {
  const manifest = cartridgeManifest(lock, ref)
  const battery = readGenerationPart(lock.dir, ref.id, 'battery', manifest)
  lock.assertHeld()
  return {ref, manifest, battery}
}

export {inspectCartridge} from '../../systems/cartridge.mjs'

const rootOf = lock => dirname(dirname(dirname(lock.dir)))
const exists = path => !!fs.lstatSync(path, {throwIfNoEntry: false})

// The path field and CLI already parsed the original spelling. Pin the
// local parent before even checking for a collision. WIN13 still refuses
// a competing name that appears between this check and publication.
function publishWindowsCopy(lock, target, write, verify) {
  const pin = openWindowsFile(target,'newTarget')
  let published = false
  try {
    if (exists(target) || (lock.dir && insideSource(target,rootOf(lock))))
      throw Error('Choose a fresh destination outside the save directory.')
    lock.assertHeld()
    const stage = join(dirname(target),'.tames-copy-' + randomBytes(16).toString('hex'))
    const folder = openWindowsFile(stage,'mkdir')
    try { write(stage) }
    finally { folder.close() }
    function checked(dir) {
      const {info} = windowsRoot(dir)
      if (info.dev !== folder.info.dev || info.ino !== folder.info.ino) throw Error('Backup folder changed.')
      verify(dir)
      return true
    }
    publishWindowsDirectory(lock,stage,target,checked)
    published = true
    checked(target)
    return target
  } catch (cause) {
    // Do not recursively remove a substituted or unconfirmed private tree.
    if (!published && cause.code !== 'EUNCERTAIN') throw cause
    throw Object.assign(Error('Copy is unconfirmed. Inspect it before choosing a new destination.'),
      {code:'EUNCERTAIN',destination:target,cause})
  } finally { pin.close() }
}

// The temporary tree is private and on the destination volume. Publication
// never replaces a file, even when one appears after the initial check.
function publishCopy(destination, lock, write, verify) {
  if (windows) return publishWindowsCopy(lock,destination,write,verify)
  const excluded = lock && rootOf(lock)
  const path = resolve(destination)
  const parent = fs.realpathSync(dirname(path))
  const target = join(parent, basename(path))
  if (!basename(path) || exists(target) || (excluded && (target === excluded || target.startsWith(excluded + '/'))))
    throw Error('Choose a fresh destination outside the save directory.')
  const stage = fs.mkdtempSync(join(parent, '.tames-copy-'))
  let published = false
  try {
    write(stage)
    syncDirectory(stage)
    verify(stage)
    renameExclusive(stage, target)
    published = true
    syncDirectory(parent)
    verify(target)
    return target
  } catch (cause) {
    if (!published) {
      fs.rmSync(stage, {recursive: true, force: true})
      throw cause
    }
    throw Object.assign(Error('Copy is unconfirmed. Inspect it before choosing a new destination.'),
      {code: 'EUNCERTAIN', destination: target, cause})
  }
}

function rawFiles(source, visit, relative = '', depth = 0) {
  if (depth > 8) throw Error('Unexpected backup depth.')
  const dir = join(source, relative)
  const pin = windows && openWindowsFile(dir,'directory')
  let items
  try {
    if (!windows) checkPrivateDirectory(dir)
    items = fs.readdirSync(dir, {withFileTypes:true})
    if (pin) pin.check()
  } finally { if (pin) pin.close() }
  for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
    const name = join(relative, item.name)
    if (item.isDirectory()) rawFiles(source, visit, name, depth + 1)
    else if (item.isFile()) visit(name, join(source, name))
    else throw Error('Cannot back up a link or special file.')
  }
}

function recoveryFiles(lock, visit) {
  const {system, digest} = ownedGame(lock)
  rawFiles(lock.dir, (name, path) => {
    if (name !== 'session.lock') visit(join('game', name), path)
  })
  if (system === 'gba') for (const ext of ['.json', '.srm']) {
    const name = digest + ext
    const path = join(rootOf(lock), name)
    if (exists(path)) visit(join('legacy', name), path)
  }
  lock.assertHeld()
}

// Never decode a damaged index to decide what survives. The list comes
// from directory entries and never from paths supplied by a backup file.
function copyRaw(destination, lock, collect, onVerified) {
  // Disk sources keep the original per-file backup ceiling. In-memory
  // sources are already bounded by the verified capture or cartridge.
  function transfer(path, source, verify = false) {
    if (typeof source === 'string') return archivePrivate(source, path, limits.state, verify)
    if (!verify) writeNew(path, source)
    else if (!readPrivate(path, source.length).equals(source)) throw Error('Backup verification failed.')
    return {size:source.length, hash:checksum(source)}
  }
  const records = []
  let header
  function write(dir) {
    const folders = new Set()
    collect((name, source) => {
      const path = join(dir, name)
      const missing = []
      for (let folder = dirname(path); folder !== dir && !folders.has(folder); folder = dirname(folder))
        missing.push(folder)
      for (const folder of missing.reverse()) {
        createPrivateDirectory(folder)
        folders.add(folder)
      }
      records.push({name, ...transfer(path, source)})
    })
    if (!records.length) throw Error('No surviving files to copy.')
    if (!windows) for (const folder of [...folders].reverse()) syncDirectory(folder)
    header = Buffer.from(JSON.stringify({version: 1, kind: 'unverified', files: records}))
    writeNew(join(dir, 'backup.json'), header)
  }
  function verify(dir) {
    checkPrivateDirectory(dir)
    if (!readPrivate(join(dir, 'backup.json'), header.length).equals(header)) throw Error('Invalid backup list.')
    let n = 0
    collect((name, source) => {
      const expected = records[n++]
      if (expected?.name !== name) throw Error('Source files changed during backup.')
      const {size,hash} = transfer(join(dir,name), source, true)
      if (size !== expected.size || hash !== expected.hash) throw Error('Backup verification failed.')
    })
    if (n !== records.length) throw Error('Source files changed during backup.')
  }
  const path = publishCopy(destination, lock, write, verify)
  onVerified?.(() => verify(path))
  return {status: 'copied', destination: path, verified: false, files: records,
    explanation: 'File bytes verified. Game identity and playability are unverified.'}
}

export function backupGame(lock, destination, onVerified) {
  ownedGame(lock)
  return copyRaw(destination, lock, visit => recoveryFiles(lock, visit), onVerified)
}

// Keep raw stored bytes, including corrupt and partial payloads. Re-read
// both source and destination before a separate clear can be confirmed.
export function archiveSlot(lock, index, number, destination) {
  const game = ownedGame(lock)
  const slot = index.slots[number - 1]
  let recheck
  const report = copyRaw(destination, lock, visit => {
    const files = slotEvidence(lock, slot.ref)
    const bytes = files.get('manifest.json')
    const expected = bytes && Object.keys(decodeRecord(bytes, 'manifest', game, slot.ref.id).payloads)
    const required = expected ? expected.map(part => filenames[part]) :
      ['manifest.json', filenames.state, filenames.frame]
    const missing = required.filter(name => !files.has(name))
    const unknown = expected ? [] : [filenames.battery, filenames.clock].filter(name => !files.has(name))
    visit('slot.json', Buffer.from(JSON.stringify({version:1, kind:'damaged-slot', playable:false,
      game, revision:index.revision, number, slot, missing, unknown})))
    for (const [name, data] of files) visit(name, data)
  }, verify => { recheck = verify })
  return {report:structuredClone(report), recheck}
}

// A repair reuses the generation's stage name. Remember each exclusive
// creation before writing so even a short write can be retried safely.
function stageWindowsSlot(lock, stage, target, parts, verify) {
  const folder = openWindowsFile(stage,'mkdir')
  const created = new Map()
  function checkIdentity(info, expected) {
    if (info.dev !== expected.dev || info.ino !== expected.ino) throw Error('Slot stage changed.')
  }
  let failure
  try {
    for (const [name,bytes] of parts) {
      const path = join(stage,name)
      createPrivate(path,file => {
        created.set(name,file.info)
        file.append(bytes)
      })
      if (!verify) {
        publishWindowsFile(lock,path,join(target,name),bytes,null)
        created.delete(name)
      }
    }
    if (verify) {
      folder.close()
      return publishWindowsDirectory(lock,stage,target,dir => {
        checkIdentity(windowsRoot(dir).info,folder.info)
        verify(dir)
        return true
      })
    }
  } catch (error) {
    if (error.code === 'EUNCERTAIN') throw error
    failure = error
  } finally { folder.close() }

  // Never sweep the stage. A competing file or an unconfirmed move must
  // survive even if this attempt already filled some of the missing parts.
  lock.assertHeld()
  for (const [name,info] of created) {
    const path = join(stage,name)
    const file = openWindowsFile(path,'read')
    try {
      // The file handle pins its parent until the checked unlink.
      checkIdentity(windowsRoot(stage).info,folder.info)
      checkIdentity(file.info,info)
      const prefix = parts.get(name).subarray(0,Number(file.info.size))
      if (BigInt(prefix.length) !== file.info.size || !file.read(Buffer.alloc(prefix.length)).equals(prefix))
        throw Error('Slot stage changed.')
      file.check()
      fs.unlinkSync(path)
    } finally { file.close() }
  }
  const empty = openWindowsFile(stage,'stageDirectory')
  try {
    checkIdentity(empty.info,folder.info)
    empty.check()
    fs.rmdirSync(stage)
  } finally { empty.close() }
  if (failure) throw failure
}

// A complete checkpoint must match the pinned manifest, including its
// original stored encodings. Stage and verify before touching the slot.
export function restoreSlotFiles(lock, positions, index, number, source, recheck) {
  const game = ownedGame(lock)
  const {ref} = index.slots[number - 1]
  const folder = backupPath(source)
  const copy = readBackup(folder)
  if (copy.header.kind !== 'checkpoint' || copy.ref.id !== ref.id || copy.ref.hash !== ref.hash)
    throw Error('Choose a matching full checkpoint.')
  positions.check(index, copy)
  const root = join(lock.dir, 'generations')
  const target = join(root, ref.id)
  if (windows) {
    const stage = join(root,'.stage-' + ref.id)
    const pin = exists(target) ? openWindowsFile(target,'directory') : null
    try {
      const current = pin ? slotEvidence(lock,ref) : []
      const parts = new Map([['manifest.json',encodeRecord(copy.manifest)]])
      for (const [part,meta] of Object.entries(copy.manifest.payloads)) {
        const bytes = readPrivate(join(folder,filenames[part]),meta.stored)
        decodePart(bytes,copy.manifest,part)
        parts.set(filenames[part],bytes)
      }
      // Fill gaps only. Preserve conflicting evidence for a separate archive.
      for (const [name,bytes] of current) {
        if (!parts.get(name)?.equals(bytes)) throw Error('Conflicting slot data. Keep both copies.')
        parts.delete(name)
      }
      if (pin) {
        recheck()
        stageWindowsSlot(lock,stage,target,parts)
      } else stageWindowsSlot(lock,stage,target,parts,dir => {
        verifyGeneration(dir,game,ref)
        recheck()
      })
    } finally { pin?.close() }
  } else {
    const stage = fs.mkdtempSync(join(root, '.stage-'))
    try {
      for (const [part,meta] of Object.entries(copy.manifest.payloads))
        writeNew(join(stage,filenames[part]), readPrivate(join(folder,filenames[part]),meta.stored))
      writeNew(join(stage,'manifest.json'), encodeRecord(copy.manifest))
      verifyGeneration(stage,game,ref)
      syncDirectory(stage)
      recheck()
      if (!exists(target)) renameExclusive(stage,target)
      else {
        const pieces = slotEvidence(lock,ref)
        const names = [...Object.keys(copy.manifest.payloads).map(part => filenames[part]),'manifest.json']
        if ([...pieces.keys()].some(name => !names.includes(name))) throw Error('Unexpected slot contents.')
        for (const name of names) {
          const next = join(stage,name)
          if (!pieces.get(name)?.equals(readPrivate(next,limits.state))) fs.renameSync(next,join(target,name))
        }
      }
      syncDirectory(target)
      syncDirectory(root)
    } finally { fs.rmSync(stage,{recursive:true,force:true}) }
  }
  const restored = positions.read(lock.dir,index,number)
  lock.assertHeld()
  return restored.ref
}

export function backupRaw(source, destination) {
  const path = backupPath(source)
  const pin = windows && openWindowsFile(path,'read')
  try {
    return copyRaw(destination, pin && {assertHeld:pin.check}, visit =>
      visit('unverified.srm', readPrivate(path, limits.battery)))
  } finally { if (pin) pin.close() }
}

function headerFor(kind, ref, manifest) {
  const {game, cartridge, clock, capturedAt, payloads} = manifest
  return {version: 1, kind, ref, game, cartridge, size: payloads.battery?.stored ?? 0, clock, capturedAt}
}

// Only a missing state may offer the active generation's cartridge.
// Never seed from a superseded history or guess an unknown clock.
export function adoptionSourceV2(lock, positions, shown) {
  const index = ownedIndexesV2(lock)?.current
  const active = index?.automatic
  if (!active?.ref || active.ref.id !== shown?.id || active.ref.hash !== shown.hash)
    return unavailable('unverified-cartridge')
  let manifest
  try { manifest = cartridgeManifest(lock, active.ref) }
  catch {
    lock.assertHeld()
    return unavailable('unverified-cartridge')
  }
  const route = positions.route(index, manifest, active.fingerprint)
  const {ref} = active
  try {
    if (!canTravel(manifest) || exists(join(lock.dir, 'generations', ref.id, filenames.state)))
      return unavailable('unverified-cartridge')
    const raw = readGenerationPart(lock.dir, ref.id, 'battery', manifest)
    const battery = decodePart(raw, manifest, 'battery')
    return {verified: true, revision: index.revision, ...route, ref, manifest, battery}
  } catch {
    return unavailable('unverified-cartridge')
  } finally {
    lock.assertHeld()
  }
}

function insideSource(destination, source) {
  return windows ? destination.toUpperCase().startsWith(source.toUpperCase() + sep)
    : fs.realpathSync(dirname(resolve(destination))) === source
}

function backupPath(folder) {
  if (windows) return folder
  return join(fs.realpathSync(dirname(resolve(folder))), basename(folder))
}

export function readBackup(folder) {
  const dir = backupPath(folder)
  checkPrivateDirectory(dir)
  const headerBytes = readPrivate(join(dir, 'backup.json'), limits.manifest)
  const {kind, ref, game} = JSON.parse(headerBytes)
  if (!['cartridge', 'checkpoint'].includes(kind)) throw Error('Unverified copy. Keep the original files.')
  checkRef(ref)
  const record = readPrivate(join(dir, 'manifest.json'), limits.manifest)
  if (checksum(record) !== ref.hash) throw Error('Backup manifest changed.')
  const manifest = decodeRecord(record, 'manifest', game, ref.id)
  const header = headerFor(kind, ref, manifest)
  if (!headerBytes.equals(Buffer.from(JSON.stringify(header))) || (kind === 'cartridge' && !canTravel(manifest)))
    throw Error('Invalid backup metadata.')
  const payloads = {}
  const keys = kind === 'cartridge' ? ['battery'] : Object.keys(manifest.payloads)
  for (const part of keys) {
    const {stored} = manifest.payloads[part]
    const bytes = readPrivate(join(dir, filenames[part]), stored)
    try { payloads[part] = decodePart(bytes, manifest, part) }
    catch { throw Error('Changed backup payload.') }
  }
  if ((windows ? windowsRoot(dir).names.size : fs.readdirSync(dir).length) !== keys.length + 2) throw Error('Unexpected backup contents.')
  if (kind === 'checkpoint') validatePosition(manifest, payloads)
  return {header, ref, manifest, payloads, battery: payloads.battery}
}

function exportCopy(lock, destination, kind, ref, {manifest, payloads}, recheck) {
  checkGame(manifest.game, ownedGame(lock))
  validatePosition(manifest, payloads)
  return publishBackup(lock, destination, kind, ref, manifest, payloads, recheck)
}

function publishBackup(lock, destination, kind, ref, manifest, payloads, recheck) {
  const header = headerFor(kind, ref, manifest)
  if (kind === 'cartridge' && !canTravel(manifest))
    return {status: 'unavailable', ...header, actions: ['checkpoint', 'cancel'],
      reason: manifest.clock !== 'none' ? 'clock-required' : 'unsupported-cartridge'}
  const metadata = Buffer.from(JSON.stringify(header))
  function write(dir) {
    writeNew(join(dir, 'manifest.json'), encodeRecord(manifest))
    for (const [name, bytes] of Object.entries(payloads)) {
      if (kind !== 'checkpoint' && name !== 'battery') continue
      const stored = manifest.payloads[name].encoding === 'raw' ? bytes :
        readGenerationPart(lock.dir, ref.id, name, manifest)
      writeNew(join(dir, filenames[name]), stored)
    }
    writeNew(join(dir, 'backup.json'), metadata)
  }
  function verify(dir) {
    lock.assertHeld()
    const copy = readBackup(dir)
    recheck?.()
    if (!metadata.equals(Buffer.from(JSON.stringify(copy.header)))) throw Error('Backup identity changed.')
  }
  const path = publishCopy(destination, lock, write, verify)
  return {status: 'copied', source: ref.id, destination: path, ...header}
}

// Only the active cartridge can be proved without a ROM or a complete
// checkpoint. Never use this evidence for a restore or a save change.
export function cartridgeExportV2(lock, positions, systems) {
  let offered
  function checked() {
    const {current,previous,writable} = classifyIndexesV2(lock)
    const index = current.index
    if (!writable || !index.automatic.ref) throw Error('Inspect both save indexes.')
    const {ref,fingerprint} = index.automatic
    const {manifest,battery} = cartridgeEvidence(lock,ref)
    positions.route(index,manifest,fingerprint)
    const bytes = decodePart(battery,manifest,'battery')
    if (!canTravel(manifest) || exists(join(lock.dir,'generations',ref.id,filenames.clock)) ||
        !systems.authorize(index.game.system,'export-cartridge',{verified:true}).allowed)
      throw Error('Cartridge export unavailable.')
    const tag = [checksum(current.bytes),previous.bytes && checksum(previous.bytes),positions.destination].join(':')
    const choice = {...headerFor('cartridge',ref,manifest),tag,canTravel:true,exportOnly:true}
    return {choice,manifest,bytes}
  }
  function inspect() {
    offered = undefined
    try {
      offered = checked().choice
      return structuredClone(offered)
    } catch { lock.assertHeld(); return null }
  }
  function exportSave({choice,destination,kind,confirmed}) {
    const shown = offered
    if (confirmed !== 'export' || kind !== 'cartridge' || !shown || !isDeepStrictEqual(choice,shown))
      throw Error('Confirm cartridge export first.')
    function recheck() {
      const data = checked()
      if (!isDeepStrictEqual(data.choice,shown)) throw Error('Review the changed position.')
      return data
    }
    const {manifest,bytes} = recheck()
    const copy = publishBackup(lock,destination,kind,shown.ref,manifest,{battery:bytes},recheck)
    return {...copy,bytes:bytes.length}
  }
  return {inspect,exportSave}
}

// The candidate owner holds the game lease for selection, the disposable
// trial and publication. Never accept a generation path from a menu.
export function portableSavesV2(lock, {positions, readRom, trial, aspect, present}) {
  const game = ownedGame(lock)
  let rejected
  function checked(shown, changing = false) {
    const state = classifyIndexesV2(lock)
    const index = state.current.index
    if (!state.writable || !index.automatic.ref) throw Error('Inspect both save indexes.')
    const rom = readRom()
    checkGame(v2Registry.profile(game.system).identify(rom), game)
    const romId = crc32(rom)
    const {ref} = index.automatic
    const orphan = !exists(join(lock.dir, 'generations', ref.id, filenames.state))
    if ((orphan || changing) && !state.cleanable) throw Error('Inspect both save indexes.')
    if (orphan || changing)
      verifyPortablePositionsV2(lock, state, positions, {romId, orphan:orphan ? ref : undefined})
    const data = orphan ? adoptionSourceV2(lock,positions,ref) : positions.read(lock.dir,index)
    if (!data?.manifest) throw Error('Unknown cartridge evidence.')
    if (!orphan) {
      verifyStateRom(data.payloads.state,rom,game.system)
      checkSavePicture(data.payloads.frame)
    }
    const {manifest} = data
    const tag = [positions.tag(index),checksum(state.current.bytes),
      state.previous.bytes && checksum(state.previous.bytes)].join(':')
    const choice = {...headerFor(orphan ? 'cartridge' : 'checkpoint',ref,manifest),
      tag, orphan, canTravel:canTravel(manifest),
      bytes:orphan ? data.battery.length : Object.values(manifest.payloads).reduce((total,part) => total + part.stored,0)}
    if (tag === rejected) throw Error('The cartridge failed verification.')
    if (shown !== undefined && !isDeepStrictEqual(choice,shown)) throw Error('Review the changed position.')
    return {state, index, rom, romId, data, choice}
  }

  function inspect() {
    try { return checked().choice }
    catch { lock.assertHeld(); return null }
  }

  function incoming(choice, source) {
    const {index} = checked(choice)
    if (!choice?.canTravel || choice.orphan) throw Error('No import target.')
    try {
      const {manifest,header} = readBackup(source)
      positions.route(index,manifest)
      if (header.kind === 'cartridge' && header.cartridge === choice.cartridge && header.size === choice.size)
        return {verified:true, source:backupPath(source), header}
    } catch { lock.assertHeld() }
    return unavailable('unverified-cartridge')
  }

  function copyUnknown({source, destination, confirmed}) {
    lock.assertHeld()
    if (confirmed !== 'copy') throw Error('Confirm the unverified copy first.')
    const path = backupPath(source)
    let raw
    if (windows) {
      try { checkPrivateDirectory(path); raw = false }
      catch (error) {
        if (error.code !== 'ENOTDIR') throw error
        raw = true
      }
    } else raw = fs.lstatSync(path).isFile()
    if (!raw && insideSource(destination,path)) throw Error('Choose another folder.')
    return copyRaw(destination,lock,visit => {
      lock.assertHeld()
      if (raw) visit('unverified.srm',readPrivate(path,limits.battery))
      else {
        checkPrivateDirectory(path)
        const names = ['backup.json','manifest.json',...Object.values(filenames)]
        const entries = windows ? [...windowsRoot(path).names] : fs.readdirSync(path)
        for (const name of entries.sort()) {
          if (!names.includes(name)) throw Error('Unexpected cartridge contents.')
          visit(join('original',name),join(path,name))
        }
      }
      lock.assertHeld()
    })
  }

  function exportSave({choice, destination, kind, confirmed}) {
    if (confirmed !== 'export' || !choice || !['checkpoint','cartridge'].includes(kind))
      throw Error('Confirm a verified save source.')
    const shown = structuredClone(choice)
    if (shown.orphan && kind !== 'cartridge') throw Error('No complete checkpoint.')
    const {data} = checked(shown)
    const recheck = () => checked(shown)
    const copy = shown.orphan
      ? publishBackup(lock,destination,kind,data.ref,data.manifest,{battery:data.battery},recheck)
      : exportCopy(lock,destination,kind,data.ref,data,recheck)
    return {...copy,bytes:kind === 'checkpoint' ? shown.bytes : shown.size}
  }

  async function prepare({choice, input, destination, confirmed}) {
    if (confirmed !== 'trial' || !choice?.canTravel) throw Error('Confirm backup and trial first.')
    const shown = structuredClone(choice)
    const {orphan} = shown
    const {state,index,rom,romId,data} = checked(shown,true)
    const external = structuredClone(input)
    if (orphan ? external !== undefined : !external?.verified ||
        !isDeepStrictEqual(incoming(shown,external.source),external))
      throw Error('Review the imported copy.')
    if (!orphan && insideSource(destination,external.source))
      throw Error('Choose a backup outside the source.')
    const source = orphan ? data : readBackup(external.source)
    const {manifest,ref,battery} = source
    const header = headerFor('cartridge',ref,manifest)
    if (!orphan && !isDeepStrictEqual(header,external.header)) throw Error('Changed cartridge.')
    let staged, recheck
    function collect(visit) {
      recoveryFiles(lock,(name,path) => {
        if (!staged || !name.startsWith(join('game','generations',staged.id) + sep)) visit(name,path)
      })
      const current = orphan ? adoptionSourceV2(lock,positions,ref) : readBackup(external.source)
      if (!isDeepStrictEqual(current.ref,ref) || !current.battery.equals(battery) ||
          (!orphan && !isDeepStrictEqual(current.header,header))) throw Error('Cartridge changed.')
      visit('incoming/backup.json', Buffer.from(JSON.stringify(header)))
      visit('incoming/manifest.json', encodeRecord(current.manifest))
      visit('incoming/battery.srm', current.battery)
    }
    const saved = copyRaw(destination,lock,collect,verify => { recheck = verify })
    function beforePublish() {
      checked(shown,true)
      recheck()
      const copy = readBackup(join(saved.destination,'incoming'))
      if (!isDeepStrictEqual(copy.header,header) || !copy.battery.equals(battery))
        throw Error('Backup does not match the cartridge.')
      return {ref:copy.ref,manifest:copy.manifest,battery:copy.battery}
    }
    const copy = beforePublish()
    let proof, moment, stage
    try {
      proof = await trial(lock,rom,'adopt',copy)
      if (proof.verified !== true) {
        if (orphan) rejected = shown.tag
        return unavailable(proof.reason,{backup:saved.destination})
      }
      const {snapshot,seeded,frames} = proof
      moment = ownCapture(timedCapture(snapshot,{frameNumber:frames,activeMs:0,capturedAt:Date.now()}),game)
      if (seeded !== checksum(battery) || moment.cartridge !== manifest.cartridge || moment.clock !== 'none' ||
          moment.payloads.battery?.length !== battery.length) throw Error('Cartridge readback differs.')
      verifyStateRom(moment.payloads.state,rom,game.system)
      checkSavePicture(moment.payloads.frame)
      stage = prepareGenerationV2(moment,true,game,positions)
    } catch (error) {
      if (orphan) rejected = shown.tag
      throw error
    }
    beforePublish()
    let decided = false
    function consume() {
      if (decided) throw Error('Review the cartridge again.')
      decided = true
    }
    async function confirm(confirmation) {
      consume()
      if (confirmation !== 'adopt') throw Error('Confirm adoption first.')
      beforePublish()
      staged = stage(lock,index.automatic.ref.id)
      const candidate = (orphan ? adoptionIndexV2 : checkpointIndex)(index,moment.build,staged)
      const adoption = {romId,ref,manifest,seeded:proof.seeded,target:staged}
      return recoverHistoryV2(lock,positions,state,candidate,{aspect,present,beforePublish,adoption,
        operation:orphan ? 'adopt' : 'import'})
    }
    return {verified:true, backup:saved.destination, explanation:proof.explanation, cancel:consume, confirm}
  }
  return {inspect, incoming, prepare, exportSave, copyUnknown}
}

export function exportSave(lock, ref, destination, kind = 'cartridge') {
  if (!['cartridge', 'checkpoint'].includes(kind)) throw Error('Unknown backup type.')
  checkRef(ref)
  const state = classifyIndexes(lock)
  const index = state.current.index
  const refs = index && [...index.histories.flatMap(h => [h.current, h.previous]),
    ...index.slots.map(s => s?.ref), index.undo, ...index.pins, index.migration?.ref]
  if (!state.writable || !refs?.some(r => r?.id === ref.id && r.hash === ref.hash))
    throw Error('Unverified source. Copy the surviving files instead.')
  return exportCopy(lock, destination, kind, ref, readGeneration(lock, ref))
}

// A first save may have failed before any generation exists. This path
// never initializes an index or changes the live resume target.
export function exportFrozen(lock, snapshot, destination, kind='checkpoint') {
  if (!['cartridge','checkpoint'].includes(kind)) throw Error('Unknown backup type.')
  const game = ownedGame(lock)
  checkGame(snapshot.game, game)
  const capture = ownCapture(snapshot)
  const id = randomBytes(16).toString('hex')
  const record = describeGeneration(game, id, null, capture)
  const manifest = decodeRecord(record, 'manifest', game, id)
  return exportCopy(lock, destination, kind, {id, hash: checksum(record)},
    {manifest, payloads: capture.payloads})
}

// Called by the frozen owner with the live core closed. The trial opens
// a disposable instance and cannot autosave. A running session supplies
// its last frozen moment too, even if it has never saved successfully.
export async function prepareAdoption(lock, {verify, rom, source, backup, frozen, expectedHash}) {
  const game = ownedGame(lock)
  checkGame(v2Registry.profile(game.system).identify(rom),game)
  const initial = classifyIndexes(lock)
  if ((!initial.empty && !initial.writable) || initial.current.index?.migration?.phase === 'staged')
    return unavailable('save-recovery')
  const external = typeof source === 'string'
  const file = external ? (windows ? source : resolve(source)) : {...source}
  const read = () => external ? readBackup(file) : cartridgeEvidence(lock, file)
  let evidence
  try { evidence = read() }
  catch { return unavailable('unverified-cartridge') }
  if (expectedHash !== undefined && evidence.ref.hash !== expectedHash)
    return unavailable('unverified-cartridge')
  if (external && evidence.header.kind !== 'cartridge') return unavailable('expected-cartridge')
  if (!external && !initial.current.index?.histories.some(row =>
    row.current.id === file.id && row.current.hash === file.hash)) return unavailable('unverified-cartridge')
  if (evidence.manifest.game.system !== game.system || evidence.manifest.game.digest !== game.digest)
    return unavailable('wrong-game')
  if (!canTravel(evidence.manifest)) return unavailable(
    evidence.manifest.clock !== 'none' ? 'clock-required' : 'unverified-cartridge')
  const capture = frozen && ownCapture(frozen)
  if (capture) {
    checkGame(capture.game, game)
    validatePosition(capture, capture.payloads)
  }
  const captureId = randomBytes(16).toString('hex')
  function collect(visit) {
    recoveryFiles(lock, visit)
    const current = read()
    if (current.ref.hash !== evidence.ref.hash || !current.battery.equals(evidence.battery))
      throw Error('The imported save changed. Review the source again.')
    visit('incoming/manifest.json', encodeRecord(current.manifest))
    visit('incoming/battery.srm', current.battery)
    if (capture) {
      visit('frozen/manifest.json', describeGeneration(game, captureId, null, capture))
      for (const [name, bytes] of Object.entries(capture.payloads)) visit('frozen/' + filenames[name], bytes)
    }
  }
  let recheck
  const saved = copyRaw(backup, lock, collect, verify => { recheck = verify })
  const {ref:incoming,manifest,battery} = evidence
  const trial = await verify(lock,rom,'adopt',{ref:incoming,manifest,battery})
  if (!trial.verified) return {...trial, backup: saved.destination}

  const {snapshot, frames, seeded, ...details} = trial
  const moment = ownCapture(timedCapture(snapshot,{frameNumber:frames,activeMs:0,capturedAt:trial.capturedAt}))
  checkGame(moment.game,game)
  validatePosition(moment,moment.payloads)
  const {frame} = moment.payloads
  for (let i = 3; i < frame.length; i += 4)
    if (frame[i] !== 255) throw Error('Invalid trial picture.')
  const key = fingerprintId(moment.build)
  const prior = initial.current.index?.histories.find(row => row.fingerprint === key)
  const orphan = !external && prior?.current.id === file.id &&
    !exists(join(lock.dir, 'generations', file.id, 'state.bin')) ? file : undefined
  const location = external ? file : join(lock.dir, 'generations', file.id, filenames.battery)
  const currentTime = capture?.capturedAt ?? (prior && !orphan ?
    readGeneration(lock, prior.current).manifest.capturedAt : null)
  const ageMs = currentTime === null ? null : Math.max(0, currentTime - trial.capturedAt)
  // File timestamps only date the copies. Games can write memory at any
  // point, so the time of the last in-game save is generally unknowable.
  const estimate = ageMs === null ? 'The age of the last in-game save is unknown.' :
    'The imported copy is ' + Math.ceil(ageMs / 60000) + ' minutes older than the current position. ' +
    'The exact amount of lost play is unknown.'
  let decided = false
  function cancel() {
    if (decided) throw Error('This preview has expired.')
    decided = true
    return {status: 'cancelled'}
  }
  function confirm() {
    if (decided) throw Error('This preview has expired.')
    decided = true
    const state = classifyIndexes(lock)
    if (state.empty !== initial.empty || (!state.empty && (!state.writable ||
        !state.current.bytes.equals(initial.current.bytes))))
      throw Object.assign(Error('The current position changed. Review the import again.'), {code: 'ESTALE'})
    recheck()
    const base = initializeIndex(lock)
    const ref = stageGeneration(lock, {...moment, frameNumber: frames, activeMs: 0, capturedAt: Date.now()})
    const next = checkpointIndex(base, moment.build, ref)
    if (orphan) next.histories.find(h => h.fingerprint === key).previous = prior.previous
    const result = commitTransition(lock, orphan ? 'adopt' : 'import', base, next, undefined, orphan)
    return {...result, ref, backup: saved.destination}
  }
  return {...details, source: location, destination: lock.dir, backup: saved.destination,
    ageMs, lossMs: null, explanation: details.explanation + ' ' + estimate,
    frame: Buffer.from(moment.payloads.frame), cancel, confirm}
}
