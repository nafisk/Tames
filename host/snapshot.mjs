import {checkGame, checkRef, checksum, encodeRecord, filenames, fingerprintId, limits} from '../src/data/storage/schema.mjs'

function damaged() {
  return Object.assign(Error('Damaged checkpoint. Keep the previous copy.'), {code: 'ECHECKPOINT'})
}

function hashes(payloads) {
  const result = {}
  for (const [name, bytes] of Object.entries(payloads)) {
    if (!Object.hasOwn(filenames, name) || !(bytes instanceof Uint8Array) ||
        bytes.buffer instanceof SharedArrayBuffer || !bytes.length || bytes.length > limits[name])
      throw damaged()
    result[name] = checksum(bytes)
  }
  return result
}

// The adapter already owns these buffers. No native references, held keys,
// presentation settings or wall-clock scheduling state cross this boundary.
export function sealSnapshot(snapshot) {
  return {...snapshot, hashes: hashes(snapshot.payloads)}
}

export function verifySnapshot(snapshot, game, info) {
  checkGame(snapshot.game, game)
  if (fingerprintId(snapshot.build) !== fingerprintId(info.build))
    throw Object.assign(Error('Checkpoint requires a different build.'),
      {code: 'EINCOMPATIBLE', requiredBuild: snapshot.build})
  const {width, height, format, cartridge, clock, payloads} = snapshot
  const names = ['state', 'frame']
  if (cartridge !== 'none') names.push('battery')
  if (clock === 'cartridge-v1') names.push('clock')
  if (width !== info.width || height !== info.height || format !== 'xrgb8888-le' ||
      !['none', 'cartridge-v1'].includes(clock) || (clock !== 'none') !== info.clock ||
      payloads.frame?.length !== width * height * 4 || payloads.state?.length > info.maxStateBytes ||
      Object.keys(payloads).length !== names.length) throw damaged()
  const actual = hashes(payloads)
  for (const name of names) {
    if (!actual[name] || actual[name] !== snapshot.hashes?.[name]) throw damaged()
  }
}

// Timing comes from the runner at the same synchronous frame boundary.
export function captureMoment(session, {frameNumber, activeMs, capturedAt}) {
  const {hashes: _, ...capture} = session.capture()
  return {...capture, frameNumber, activeMs, capturedAt}
}

// Recheck the reference when bytes have passed through another process.
// The adapter checks the payloads against these original hashes on restore.
export function generationSnapshot({manifest, payloads}, ref) {
  checkRef(ref)
  if (manifest.id !== ref.id || checksum(encodeRecord(manifest)) !== ref.hash) throw damaged()
  const {game, build, width, height, format, cartridge, clock} = manifest
  const hashes = Object.fromEntries(Object.entries(manifest.payloads).map(([key, meta]) => [key, meta.hash]))
  return {game, build, width, height, format, cartridge, clock, hashes, payloads}
}

// Run verification in an isolated recovery owner with no timer, commands
// or save callbacks. A successful deserialize alone is insufficient.
export function verifyRestoredMoment(adapter,rom,generation,ref) {
  const snapshot=generationSnapshot(generation,ref)
  const player=adapter.open(rom)
  try {
    const frame=player.restore(snapshot)
    const verified=player.capture()
    for (const key of ['frame','battery','clock']) {
      const expected=snapshot.payloads[key], actual=verified.payloads[key]
      if (expected ? !actual || !Buffer.from(actual).equals(expected) : actual)
        throw Object.assign(Error('Recovered memory differs.'),{code:'EMEMORY'})
    }
    return {width:frame.width,height:frame.height,aspect:frame.aspect,pixels:frame.pixels.slice(),id:ref.hash}
  } finally { player.close() }
}
