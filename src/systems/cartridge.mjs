import {checkGame, checkRef, checksum} from '../contracts/records.mjs'
import {manifestCodec, saveProfile} from './mgba/compat.mjs'

const unavailable = (reason, details = {}) => ({
  verified: false, reason, actions: ['copy', 'cancel'], ...details
})

// Only a validated manifest can establish a portable battery. A clock
// always requires the complete checkpoint. Capacity alone proves nothing.
export function canTravel({game, build, cartridge, clock, payloads}) {
  const size = payloads.battery?.decoded
  if (clock !== 'none' || !size) return false
  const {memorySizes, portable} = saveProfile(game.system,build)
  return portable(cartridge) && Object.hasOwn(memorySizes,cartridge) && memorySizes[cartridge].includes(size)
}

export function adoptionPrompt() {
  return {actions: ['confirm-adoption', 'copy', 'cancel'],
    explanation: 'This copy starts at the last in-game save. Progress after that save will be lost.'}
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
        checksum(manifestCodec.encode(manifest)) !== ref.hash) return unavailable('unverified-cartridge')
    const {game, cartridge, capturedAt, clock, payloads} = manifest
    details = {game: {...game}, cartridge, capturedAt, clock, size: payloads.battery?.decoded ?? 0}
    checkGame(game, {system: adapter.profile.id, digest: checksum(rom)})
    if (!(battery instanceof Uint8Array) ||
        battery.buffer instanceof SharedArrayBuffer || battery.length !== details.size ||
        checksum(battery) !== payloads.battery.hash) return unavailable('unverified-cartridge', details)
    // RTC cartridges need the complete checkpoint until a separate
    // portable clock format has passed the same write-and-reopen tests.
    if (clock !== 'none') return unavailable('clock-required', details)
    if (!canTravel(manifest)) return unavailable('unverified-cartridge', details)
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
    return {verified: true, ...details, frames, snapshot, seeded: checksum(copy), ...adoptionPrompt()}
  } catch (error) {
    const reason = {EIDENTITY: 'wrong-game', EMEMORY: 'memory-mismatch', EBUSY: 'busy'}[error.code]
    return unavailable(reason ?? 'unverified-cartridge', details)
  } finally { player?.close() }
}
