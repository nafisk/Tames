import {generationSnapshot, timedCapture} from '../contracts/snapshot.mjs'

export function captureMoment(session, timing) {
  return timedCapture(session.capture(), timing)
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
