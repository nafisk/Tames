import {ownedGame} from './lock.mjs'
import {checkGame, checkRef, checksum, decodeRecord, encodeRecord, readGenerationPart} from './schema.mjs'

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
