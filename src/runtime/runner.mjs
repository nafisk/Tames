import {setImmediate as yieldTurn} from 'node:timers/promises'
import {timing} from '../systems/profile.mjs'
import {coldPicture} from './frame.mjs'

function instant(value) {
  if (!Number.isFinite(value) || value < 0) throw RangeError('Invalid monotonic time.')
  return value
}

// All intervals are monotonic milliseconds. The adapter owns civil time.
// Schedule samples from their ordinal, so rounding each tick cannot discard
// a fraction of a frame or accumulate a bias at non-integer rates.
export function gameRunner(player, {now = () => performance.now(), frameNumber = 0, activeMs = 0,
  paused = false, resumed = false, sleepMs = 1000, onFrame = () => {}, onSpeed = () => {},
  yieldStep = yieldTurn, canStep = () => true, onSleep = () => {}, input, metrics} = {}) {
  let {fps} = timing(player.describe())
  if (![frameNumber, activeMs].every(n => Number.isSafeInteger(n) && n >= 0) ||
      !Number.isFinite(sleepMs) || sleepMs <= 0) throw RangeError('Invalid runner timing.')
  let initial = frameNumber, baseMs = 0, attempted = false
  let cursor = instant(now()), active = activeMs, gameMs = 0, speed = 1
  let advancing = false, epoch = 0, sleeps = 0
  const boundary = () => baseMs + (frameNumber - initial + 1) * 1000 / fps
  function rebase(frame) {
    if (frame?.fps === undefined || frame.fps === fps) return
    fps = timing(frame).fps
    // Anchor to the exact emulated boundary, including any fractional
    // milliseconds. The rest of this tick runs at the new rate.
    initial = frameNumber
    baseMs = gameMs
  }
  const status = () => ({frameNumber, activeMs: Math.round(active), gameMs, speed, paused, sleeps,
    time: cursor, nextSample: paused ? null : cursor + (boundary() - gameMs) / speed})

  function interrupt(frozen, time = now(), controllerAt) {
    cursor = Math.max(cursor, instant(time))
    ++epoch
    input?.clear(cursor, controllerAt)
    paused = frozen
    if (speed !== 1) {
      speed = 1
      onSpeed(speed, cursor)
    }
    return status()
  }
  function setSpeed(rate) {
    if (rate !== 1 && rate !== 4) throw RangeError('Expected normal or accelerated speed.')
    if (!paused && speed !== rate) {
      speed = rate
      onSpeed(speed, cursor)
    }
  }
  async function advance(until = now()) {
    instant(until)
    if (advancing) throw Error('A runner tick is already in progress.')
    if (until < cursor) return status()
    if (paused) { cursor = until; return status() }
    if (until - cursor > sleepMs) {
      ++sleeps
      onSleep()
      return interrupt(false, until)
    }
    const branch = epoch
    advancing = true
    try {
      while (branch === epoch) {
        input?.drain(cursor, setSpeed)
        if (cursor >= until || branch !== epoch) break
        const limit = Math.min(until, input?.nextChange() ?? Infinity)
        const next = boundary()
        const due = cursor + (next - gameMs) / speed
        const step = due <= limit + 1e-8
        // Leave this interval outstanding until the audio consumer has
        // room for another burst. Never discard a fraction of a game step.
        if (step && !canStep(speed)) break
        const end = step ? Math.min(limit, due) : limit
        const delta = end - cursor
        active += delta
        metrics?.interval(delta, speed)
        gameMs = step ? next : gameMs + delta * speed
        cursor = end
        if (!step) continue
        input?.drain(cursor, setSpeed)
        if (branch !== epoch) break
        const frame = player.step(input?.sample(cursor, frameNumber + 1))
        ++frameNumber
        rebase(frame)
        metrics?.step(frame.samples)
        onFrame(frame, status())
        if (branch === epoch && cursor < until) await yieldStep()
      }
      return status()
    } finally { advancing = false }
  }
  async function boot() {
    if (resumed || attempted || !paused || advancing || frameNumber || active || gameMs)
      throw Error('Cold boot is unavailable.')
    attempted = true
    const {frame, steps} = await coldPicture(player)
    // Count the actual core steps in snapshots without charging them as
    // active time or forcing the scheduler to wait for them again.
    initial = frameNumber = steps
    rebase(frame)
    return frame
  }
  return Object.freeze({advance, status, boot, setSpeed, post: event => !paused && !!input?.post(event),
    currentInput: at => input ? input.current(at) : Number.isFinite(at),
    pause: (time, at) => interrupt(true, time, at),
    resume: (time, at) => interrupt(false, time, at)})
}
