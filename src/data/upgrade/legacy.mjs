import childProcess from 'node:child_process'
import fs from 'node:fs'
import {isAbsolute, join} from 'node:path'
import {expectedBuild} from '../../systems/mgba/compat.mjs'
import {decodeCheckpoint} from '../../systems/mgba/state.mjs'
import {gba} from '../../systems/profile.mjs'
import {sealSnapshot} from '../../contracts/snapshot.mjs'
import {validateSettings} from '../settings.mjs'
import {checkGame, checksum, gbaSave} from '../../contracts/records.mjs'
import {home} from '../root.mjs'
import {lockMigration} from '../lock.mjs'
import {checkPrivateDirectory, readPrivate, renameExclusive, syncDirectory, writeNew} from '../files.mjs'

const probe = join(import.meta.dirname, '../../../.native/legacy-owner')

// Neither PID files nor the process table alone exclude a new v1 open.
// Repeat this check under the migration lock after fencing a game.
function scan(upgrade) {
  return childProcess.spawnSync(probe, upgrade ? ['--upgrade'] : [], {
    env: {}, timeout: 3000, killSignal: 'SIGKILL', maxBuffer: 65536,
    stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8'
  })
}

function scanOwners(upgrade) {
  // Node can be between fork and exec while the process list is read.
  // A new complete scan must succeed. Never reuse a partial result.
  for (let remaining = 2; ; --remaining) {
    const result = scan(upgrade)
    if (!remaining || result.error || result.signal || result.status !== 2 || result.stdout !== '')
      return result
  }
}

function uncertainScan() {
  const message = 'Could not check for older Tames players. Keep saves closed and check the installation.'
  return Object.assign(Error(message), {code: 'EUNCERTAIN', publicMessage: message})
}

// Only root preparation needs to exclude the three-slot writers too.
// Repeat under the root and writer locks and again before sealing.
export function requireOlderPlayersStopped() {
  let result
  try { result = scanOwners(true) } catch { throw uncertainScan() }
  if (!result || result.error || result.signal) throw uncertainScan()
  const {status, stdout} = result
  if (status === 0 && stdout === 'clear\n') return
  // The old probe silently ignores arguments. Its empty success cannot
  // authorize an upgrade. Exit 3 identifies a possible owner only.
  if ((status !== 0 && status !== 3) || typeof stdout !== 'string' || !/^[1-9]\d{0,9}\n$/.test(stdout))
    throw uncertainScan()
  const owner = Number(stdout)
  if (owner <= 1 || owner > 2147483647 || owner === process.pid) throw uncertainScan()
  const label = status === 0 ? 'Older Tames or TermGBA player' : 'Possible older Tames or TermGBA player'
  const message = label + ' (PID ' + owner + '). Wait for imports to finish. ' +
    'Choose Quit at Home or save and detach in the game (Ctrl+D in Tames, D in the original TermGBA). Then retry.'
  throw Object.assign(Error(message), {
    code: status === 0 ? 'EBUSY' : 'EUNCERTAIN', owner, publicMessage: message
  })
}

function requireStopped() {
  const result = scanOwners(false)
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

export function beginMigration(root = home,{inspect=false}={}) {
  const lock = lockMigration(root,inspect)
  try {
    const source = guardedSource(lock)
    return {...source, fence:inspect ? undefined : source.fence, close:lock.close}
  } catch (error) {
    lock.close()
    throw error
  }
}

// A prepared home already holds its permanent migration guard. Opening a
// second descriptor would contend with it and could rewrite its PID bytes.
export function guardedSource(lock) {
  function recheck() {
    lock.assertHeld()
    requireStopped()
    lock.assertHeld()
  }
  recheck()
  return {dir:lock.dir, recheck, fence:game => installBarrier(lock, game, recheck)}
}

// A read-only library cannot create a missing migration lock. This path
// only verifies an existing fence while the caller holds game ownership.
// It cannot create the marker, change the catalog or migrate a game.
export function verifyUnmigratedFence(lock, root, game) {
  function verify() {
    lock.assertHeld()
    requireStopped()
    if (fs.lstatSync(join(root,'migration.lock'), {throwIfNoEntry:false}) ||
        fs.lstatSync(join(lock.dir,'v1'), {throwIfNoEntry:false}))
      throw Error('Check migration ownership and originals.')
    const inputs = legacyInputs(root, game)
    if (inputs.checkpoint || inputs.battery) throw Error('Legacy progress requires migration.')
    lock.assertHeld()
  }
  verify()
  syncDirectory(join(root,personalDigest(game)+'.json.pid'))
  syncDirectory(root)
  verify()
}

const checkpointLimit = 8 << 20
function v1JSON(bytes, limit) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > limit) throw Error('Invalid v1 record size.')
  const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes)
  const data = JSON.parse(text)
  // The original writer emits one compact object. Reject duplicate keys,
  // alternate encodings and trailing content before trusting any fields.
  if (!data || Object.getPrototypeOf(data) !== Object.prototype || JSON.stringify(data) !== text)
    throw Error('Invalid v1 record encoding.')
  return data
}

export function decodeLegacyPointer(bytes) {
  const value = v1JSON(bytes, 65536)
  if (value.path === '--test-rom' || value.path === '--preview') return null
  const {id, path} = value
  personalDigest({system: 'gba', digest: id})
  if (Object.keys(value).length !== 2 || typeof path !== 'string' || !isAbsolute(path) ||
      !path.isWellFormed() || Buffer.byteLength(path) > 4096 || /[\p{Cc}\p{Bidi_Control}]/u.test(path))
    throw Error('Invalid v1 game location.')
  return {game: {system: 'gba', digest: id}, path}
}

function preferences(record) {
  const settings = {}
  if (['Fit', 'Fill', 'Integer'].includes(record.layout)) settings.layout = record.layout.toLowerCase()
  if (typeof record.hideHud === 'boolean') settings.statusRow = !record.hideHud
  if (typeof record.smooth === 'boolean') settings.smooth = record.smooth
  if (typeof record.muted === 'boolean') settings.muted = record.muted
  if (Number.isInteger(record.volume) && record.volume >= 0 && record.volume <= 100)
    settings.volume = record.volume
  return validateSettings(settings, gba, 'game')
}

// Pure decoding. No library load, emulator step, publication or change to
// source bytes. All four historical tints used the same raw GBA picture.
export function decodeLegacy(game, checkpoint, battery, destination = expectedBuild) {
  checkGame(game)
  const digest = personalDigest(game)
  if (!checkpoint) {
    if (!battery) return null
    throw Object.assign(Error('Only unverified cartridge data remains.'), {code: 'EORPHAN'})
  }
  const record = v1JSON(checkpoint, checkpointLimit)
  if (record.id !== digest) throw Object.assign(Error('Wrong legacy game.'), {code: 'EIDENTITY'})
  if (record.version !== 1 || ![0, 1, 2, 3].includes(record.style) || ![0, 1].includes(record.scene) ||
      !Number.isSafeInteger(record.frames) || record.frames < 0 || !record.game)
    throw Error('Invalid v1 checkpoint fields.')
  // The old format has frame count only. This is a nominal duration,
  // since v1 does not record how long Space was held.
  const activeMs = Math.round(record.frames * 1000 / gba.fps)
  if (!Number.isSafeInteger(activeMs)) throw Error('Invalid v1 play duration.')
  const {state, picture, ram, clock, cartridge} = decodeCheckpoint(record.game, destination)
  if (battery != null && (!Buffer.isBuffer(battery) || !battery.length || !battery.equals(ram)))
    throw Object.assign(Error('Legacy cartridge copies disagree. Keep both files.'), {code: 'ECONFLICT'})
  for (let i = 3; i < picture.length; i += 4) picture[i] = 255
  const snapshot = sealSnapshot({game: {...game}, build: {...destination},
    width: gba.width, height: gba.height, format: 'xrgb8888-le', cartridge,
    clock: clock ? 'cartridge-v1' : 'none',
    payloads: {state, frame: picture, ...(ram.length && {battery: ram}), ...(clock && {clock})}})
  return {snapshot, preferences: preferences(record), frameNumber: record.frames, activeMs,
    source: {digest, checkpoint: checksum(checkpoint), battery: battery ? checksum(battery) : null}}
}

export function legacyInputs(dir, game) {
  const digest = personalDigest(game)
  verifyBarrier(dir, game)
  const path = join(dir, digest + '.json')
  const read = (file, limit) => fs.lstatSync(file, {throwIfNoEntry: false}) ?
    readPrivate(file, limit) : null
  const checkpoint = read(path, checkpointLimit)
  const battery = read(join(dir, digest + '.srm'), gbaSave.maxima.battery)
  return {checkpoint, battery, capturedAt: checkpoint ? Math.trunc(fs.lstatSync(path).mtimeMs) : null}
}

export function checkLegacyInputs(inputs, recorded) {
  for (const key of ['checkpoint', 'battery']) {
    if ((inputs[key] === null ? null : checksum(inputs[key])) !== recorded[key])
      throw Object.assign(Error('Legacy data changed. Preserve both copies.'), {code: 'ECONFLICT'})
  }
}

export function readLegacy(source, game, destination = expectedBuild) {
  source.recheck()
  const inputs = legacyInputs(source.dir, game)
  const decoded = decodeLegacy(game, inputs.checkpoint, inputs.battery, destination)
  if (decoded) decoded.capturedAt = inputs.capturedAt
  source.recheck()
  verifyBarrier(source.dir, game)
  return decoded
}
