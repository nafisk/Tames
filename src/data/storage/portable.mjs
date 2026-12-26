import fs from 'node:fs'
import {decodePart} from './read.mjs'
import {randomBytes} from 'node:crypto'
import {basename, dirname, join, resolve} from 'node:path'
import {ownedGame} from '../lock.mjs'
import {checkGame, checkRef, checksum, filenames, fingerprintId, limits} from '../../contracts/records.mjs'
import {decodeRecord, encodeRecord, readGenerationPart} from './schema.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'
import {describeGeneration, ownCapture, readGeneration, stageGeneration} from './generation.mjs'
import {checkpointIndex, classifyIndexes, initializeIndex} from './index.mjs'
import {commitTransition} from './transition.mjs'
import {validateState} from '../../systems/mgba/state.mjs'

const unavailable = (reason, details = {}) => ({
  verified: false, reason, actions: ['copy', 'cancel'], ...details
})

// Salvage just these two parts. A missing emulator state or frame must
// neither erase the surviving file nor make the whole generation playable.
export function cartridgeEvidence(lock, ref) {
  const game = ownedGame(lock)
  checkRef(ref)
  const record = readGenerationPart(lock.dir, ref.id, 'manifest')
  if (checksum(record) !== ref.hash) throw Error('Changed cartridge manifest.')
  const manifest = decodeRecord(record, 'manifest', game, ref.id)
  const battery = readGenerationPart(lock.dir, ref.id, 'battery')
  lock.assertHeld()
  return {ref, manifest, battery}
}

// A standalone raw file, even with a familiar name and length, has no
// provenance. Use the original manifest reference for a surviving battery
// or a verified export. This function never has a publication handle.
export function inspectCartridge(adapter, rom, evidence) {
  let details = {}
  let player
  try {
    const {ref, manifest, battery} = evidence
    checkRef(ref)
    if (manifest.kind !== 'manifest' || manifest.id !== ref.id ||
        checksum(encodeRecord(manifest)) !== ref.hash) return unavailable('unverified-cartridge')
    const {game, cartridge, capturedAt, clock, payloads} = manifest
    details = {game: {...game}, cartridge, capturedAt, clock, size: payloads.battery?.decoded ?? 0}
    checkGame(game, {system: adapter.profile.id, digest: checksum(rom)})
    if (!['eeprom', 'sram', 'flash'].includes(cartridge) || !(battery instanceof Uint8Array) ||
        battery.buffer instanceof SharedArrayBuffer || battery.length !== details.size ||
        checksum(battery) !== payloads.battery.hash) return unavailable('unverified-cartridge', details)
    // RTC cartridges need the complete checkpoint until a separate
    // portable clock format has passed the same write-and-reopen tests.
    if (clock !== 'none') return unavailable('clock-required', details)
    const copy = Buffer.from(battery)
    player = adapter.open(rom)
    const info = player.describe()
    if (info.clock) return unavailable('clock-required', details)
    if (!info.snapshots || !info.seedMemory || !info.readMemory)
      return unavailable('unverified-cartridge', details)
    player.seedMemory(copy)
    // Compare before executing any instructions. A real boot can update
    // counters or rotate in-game slots, so its final bytes may differ.
    if (!player.readMemory().subarray(0, copy.length).equals(copy))
      return unavailable('memory-mismatch', details)
    let haveFrame = false
    const frames = Math.ceil(info.fps * 2)
    for (let i = 0; i < frames; i++) {
      const frame = player.step()
      if (frame.pixels) haveFrame = true
    }
    const actual = player.describe()
    if (!haveFrame || actual.clock || actual.memory !== cartridge ||
        !player.capability('import-memory').enabled)
      return unavailable('unverified-cartridge', details)
    const snapshot = player.capture()
    const after = player.readMemory()
    checkGame(snapshot.game, game)
    if (after.length !== copy.length || snapshot.cartridge !== cartridge ||
        !after.equals(snapshot.payloads.battery)) return unavailable('memory-mismatch', details)
    return {verified: true, ...details, frames, snapshot, actions: ['confirm-adoption', 'copy', 'cancel'],
      explanation: 'This copy starts at the last in-game save. Progress after that save will be lost.'}
  } catch (error) {
    const reason = {EIDENTITY: 'wrong-game', EMEMORY: 'memory-mismatch', EBUSY: 'busy'}[error.code]
    return unavailable(reason ?? 'unverified-cartridge', details)
  } finally { player?.close() }
}

const rootOf = lock => dirname(dirname(dirname(lock.dir)))
const exists = path => !!fs.lstatSync(path, {throwIfNoEntry: false})

// The temporary tree is private and on the destination volume. Publication
// never replaces a file, even when one appears after the initial check.
function publishCopy(destination, excluded, write, verify) {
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
  checkPrivateDirectory(dir)
  for (const item of fs.readdirSync(dir, {withFileTypes: true}).sort((a, b) => a.name.localeCompare(b.name))) {
    const name = join(relative, item.name)
    if (item.isDirectory()) rawFiles(source, visit, name, depth + 1)
    else if (item.isFile()) visit(name, readPrivate(join(source, name), limits.state))
    else throw Error('Cannot back up a link or special file.')
  }
}

function recoveryFiles(lock, visit) {
  const {digest} = ownedGame(lock)
  rawFiles(lock.dir, (name, bytes) => {
    if (name !== 'session.lock') visit(join('game', name), bytes)
  })
  for (const ext of ['.json', '.srm']) {
    const name = digest + ext
    const path = join(rootOf(lock), name)
    if (exists(path)) visit(join('legacy', name), readPrivate(path, limits.state))
  }
  lock.assertHeld()
}

// Never decode a damaged index to decide what survives. The list comes
// from directory entries and never from paths supplied by a backup file.
function copyRaw(destination, excluded, collect, onVerified) {
  const records = []
  let header
  function write(dir) {
    const folders = new Set()
    collect((name, bytes) => {
      const path = join(dir, name)
      let folder = dirname(path)
      fs.mkdirSync(folder, {recursive: true, mode: 0o700})
      while (folder !== dir) {
        folders.add(folder)
        folder = dirname(folder)
      }
      writeNew(path, bytes)
      records.push({name, size: bytes.length, hash: checksum(bytes)})
    })
    if (!records.length) throw Error('No surviving files to copy.')
    for (const folder of [...folders].sort((a, b) => b.length - a.length)) syncDirectory(folder)
    header = Buffer.from(JSON.stringify({version: 1, kind: 'unverified', files: records}))
    writeNew(join(dir, 'backup.json'), header)
  }
  function verify(dir) {
    checkPrivateDirectory(dir)
    if (!readPrivate(join(dir, 'backup.json'), header.length).equals(header)) throw Error('Invalid backup list.')
    let n = 0
    collect((name, bytes) => {
      const expected = records[n++]
      if (expected?.name !== name || checksum(bytes) !== expected.hash ||
          !readPrivate(join(dir, name), bytes.length).equals(bytes)) throw Error('Backup verification failed.')
    })
    if (n !== records.length) throw Error('Source files changed during backup.')
  }
  const path = publishCopy(destination, excluded, write, verify)
  onVerified?.(() => verify(path))
  return {status: 'copied', destination: path, verified: false, files: records,
    explanation: 'File bytes verified. Game identity and playability are unverified.'}
}

export function backupGame(lock, destination) {
  ownedGame(lock)
  return copyRaw(destination, rootOf(lock), visit => recoveryFiles(lock, visit))
}

export function backupRaw(source, destination) {
  const path = join(fs.realpathSync(dirname(resolve(source))), basename(source))
  return copyRaw(destination, null, visit => visit('unverified.srm', readPrivate(path, limits.battery)))
}

function headerFor(kind, ref, manifest) {
  const {game, cartridge, clock, capturedAt, payloads} = manifest
  return {version: 1, kind, ref, game, cartridge, size: payloads.battery?.stored ?? 0, clock, capturedAt}
}

function checkMemory(manifest, payloads) {
  if (manifest.game.system === 'gba')
    validateState(payloads.state, payloads.battery ?? Buffer.alloc(0), payloads.clock, manifest.cartridge)
}

function canTravel(manifest) {
  return manifest.game.system === 'gba' && manifest.clock === 'none' &&
    ['sram', 'flash', 'eeprom'].includes(manifest.cartridge)
}

export function readBackup(folder) {
  const dir = join(fs.realpathSync(dirname(resolve(folder))), basename(folder))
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
    try { payloads[part] = decodePart(bytes, manifest.payloads[part], part) }
    catch { throw Error('Changed backup payload.') }
  }
  if (fs.readdirSync(dir).length !== keys.length + 2) throw Error('Unexpected backup contents.')
  if (kind === 'checkpoint') checkMemory(manifest, payloads)
  return {header, ref, manifest, payloads, battery: payloads.battery}
}

function exportCopy(lock, destination, kind, ref, {manifest, payloads}) {
  checkGame(manifest.game, ownedGame(lock))
  checkMemory(manifest, payloads)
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
        readGenerationPart(lock.dir, ref.id, name)
      writeNew(join(dir, filenames[name]), stored)
    }
    writeNew(join(dir, 'backup.json'), metadata)
  }
  function verify(dir) {
    lock.assertHeld()
    const copy = readBackup(dir)
    if (!metadata.equals(Buffer.from(JSON.stringify(copy.header)))) throw Error('Backup identity changed.')
  }
  const path = publishCopy(destination, rootOf(lock), write, verify)
  return {status: 'copied', source: ref.id, destination: path, ...header}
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
export function prepareAdoption(lock, {adapter, rom, source, backup, frozen, expectedHash}) {
  const game = ownedGame(lock)
  checkGame(game, {system: adapter.profile.id, digest: checksum(rom)})
  const initial = classifyIndexes(lock)
  if ((!initial.empty && !initial.writable) || initial.current.index?.migration?.phase === 'staged')
    return unavailable('save-recovery')
  const external = typeof source === 'string'
  const file = external ? resolve(source) : {...source}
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
    checkMemory(capture, capture.payloads)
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
  const saved = copyRaw(backup, rootOf(lock), collect, verify => { recheck = verify })
  const trial = inspectCartridge(adapter, rom, evidence)
  if (!trial.verified) return {...trial, backup: saved.destination}

  const {snapshot, frames, ...details} = trial
  const {hashes: _, ...moment} = snapshot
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
