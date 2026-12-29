import {checkCapture, checkGame, checkRef, checksum, fingerprintId, manifestCodecFor, modeMetadata} from './records.mjs'

function damaged() {
  return Object.assign(Error('Damaged checkpoint. Keep the previous copy.'), {code: 'ECHECKPOINT'})
}

function checkedPayloads(snapshot, lookup) {
  try { return checkCapture(snapshot, snapshot.game, lookup) }
  catch (error) {
    if (error.code === 'EINCOMPATIBLE') throw error
    throw damaged()
  }
}

function hashes(snapshot, lookup) {
  return Object.fromEntries(Object.entries(checkedPayloads(snapshot, lookup)).map(([name, bytes]) =>
    [name, checksum(bytes)]))
}

// The adapter already owns these buffers. No native references, held keys,
// presentation settings or wall-clock scheduling state cross this boundary.
export function sealSnapshot(snapshot, lookup) {
  return {...snapshot, hashes: hashes(snapshot, lookup)}
}

export function verifySnapshot(snapshot, game, info, lookup) {
  checkGame(snapshot.game, game)
  if (fingerprintId(snapshot.build) !== fingerprintId(info.build))
    throw Object.assign(Error('Checkpoint requires a different build.'),
      {code: 'EINCOMPATIBLE', requiredBuild: snapshot.build})
  const rules = lookup(game.system, info.build)
  // A variable save names its own complete mode. checkCapture matches it
  // against one declared mode, independently of the power-on display.
  if ((!rules.modes && (snapshot.width !== info.width || snapshot.height !== info.height)) ||
      typeof info.clock !== 'boolean' ||
      snapshot.clock !== (info.clock ? rules.clockFormat : 'none') ||
      snapshot.payloads?.state?.length > info.maxStateBytes)
    throw damaged()
  for (const [name, digest] of Object.entries(hashes(snapshot, () => rules))) {
    if (digest !== snapshot.hashes?.[name]) throw damaged()
  }
}

// Timing comes from the runner at the same synchronous frame boundary.
export function timedCapture(snapshot, {frameNumber, activeMs, capturedAt}) {
  const {hashes: _, ...capture} = snapshot
  return {...capture, frameNumber, activeMs, capturedAt}
}

// Recheck the reference when bytes have passed through another process.
// The adapter checks the payloads against these original hashes on restore.
export function generationSnapshot({manifest, payloads}, ref, lookup) {
  checkRef(ref)
  if (manifest.id !== ref.id || checksum(manifestCodecFor(lookup).encode(manifest)) !== ref.hash)
    throw damaged()
  const {game, build, width, height, format, cartridge, clock} = manifest
  const hashes = Object.fromEntries(Object.entries(manifest.payloads).map(([key, meta]) => [key, meta.hash]))
  const snapshot = {game, build, width, height, ...(manifest.version === 2 && modeMetadata(manifest)),
    format, cartridge, clock, hashes, payloads}
  for (const [part, bytes] of Object.entries(checkedPayloads(snapshot, lookup))) {
    if (bytes.length !== manifest.payloads[part].decoded || checksum(bytes) !== hashes[part]) throw damaged()
  }
  return snapshot
}
