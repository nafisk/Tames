import {setImmediate as yieldTurn} from 'node:timers/promises'
import {packPixels, sameMode} from '../systems/adapter.mjs'
import {timing} from '../systems/profile.mjs'

const failure = () => Object.assign(Error('No complete first picture.'), {code: 'EPICTURE'})

// Called at most once per cold core while its scheduler is paused. Discard
// all boot samples. They predate the first picture the user can control.
export async function coldPicture(player, {now = () => performance.now(), timeout = 2000,
  yieldStep = yieldTurn} = {}) {
  const end = now() + timeout
  const limit = Math.floor(2 * player.describe().fps)
  try {
    for (let steps = 1; steps <= limit && now() < end; ++steps) {
      const frame = player.step([])
      if (now() >= end) break
      if (frame?.pixels && !frame.duplicate) {
        if (!(frame.pixels instanceof Uint32Array) || !frame.pixels.length ||
            frame.pixels.length !== frame.width * frame.height) throw failure()
        return {steps, frame: {...frame, samples: new Int16Array()}}
      }
      if (steps < limit) await yieldStep()
    }
    throw failure()
  } finally { player.resetAudio() }
}

// A software adapter may pad each row. Stride is measured in 32-bit pixels.
// The output never aliases the source or the last good copy used for repeats.
export function frameStream() {
  let previous
  function push(frame) {
    const {width, height, aspect, pixels, duplicate} = frame
    const timed = 'fps' in frame || 'sampleRate' in frame || 'channels' in frame
    const mode = timed ? timing(frame) : {width, height, aspect}
    const changed = width !== previous?.width || height !== previous?.height
    const geometryChanged = changed || aspect !== previous?.aspect
    // Older raw callbacks signal a wait with null. Explicit repeats must
    // identify an existing image, even when the dimensions haven't changed.
    if ((duplicate !== undefined && typeof duplicate !== 'boolean') || (duplicate && pixels !== null))
      throw TypeError('Invalid raw repeat.')
    if (pixels === null && (duplicate || (previous && (timed || previous.fps !== undefined))) &&
        (!previous || !sameMode(previous, mode)))
      throw Object.assign(Error('Repeat without a matching picture.'), {code:'EFIRSTREPEAT'})
    const owned = packPixels(frame)
    if (pixels === null && changed) {
      previous = undefined
      return {...mode, pixels: null, duplicate: false, geometryChanged}
    }
    previous = {...mode, pixels: owned ?? previous.pixels}
    return {...previous, pixels: previous.pixels.slice(), duplicate: !owned, geometryChanged}
  }
  return {push, reset() { previous = undefined }}
}
