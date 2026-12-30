import {Worker, parentPort, workerData} from 'node:worker_threads'
import {openSettingsV2} from '../data/settings-writer.mjs'

const cues = ['move','accept','back','error']

// The menu owns its output. Read the existing preferences passively at
// startup, then follow the menu or session owner's accepted changes.
export function menuFeedback({root, open = warmMenuAudio}) {
  let user, stream, volume = 0, generation = 0
  function remember(report) {
    const values = report?.choices?.user?.values
    if (!values) return
    const limits = report.audioLimits
    user = limits ? {...values, volume:Math.min(values.volume, limits.volume),
      muted:values.muted || limits.muted} : values
  }
  try {
    const initial = openSettingsV2({root}).review()
    if (!initial.needsChoice) remember(initial)
  }
  catch { /* The settings screen owns recovery. Keep navigation silent. */ }

  function cancel() {
    generation++
    volume = 0
    stream?.cancel()
  }
  function update(page, play, focused) {
    const report = page?.report?.choices ? page.report : play?.settings
    remember(report)
    const values = play ? report?.actual : user
    const enabled = values?.menuAudio ?? user?.menuAudio
    if (!page || !focused || report?.needsChoice || !enabled || values?.muted || !values?.volume) {
      if (volume) cancel()
      return
    }
    volume = values.volume
    if (stream === undefined) {
      try { stream = open() }
      catch { stream = null }
    }
    stream?.music?.(!play && user.menuMusic ? volume : 0)
  }

  function begin(page, command, accepted) {
    const key = command.key?.name
    const back = command.type === 'cancel'
    if (!back && (command.type !== 'ui' || ['capture','pad'].includes(command.owner) ||
        (command.owner === 'field' && !['return','up','down','pageup','pagedown'].includes(key)) ||
        key === '/')) return
    const before = page.model
    const selected = before.selected
    const action = before.items?.[selected]?.action
    const token = generation
    // The handler may change selection in place, fail validation or await
    // a route. Never replay a command after leaving this focus generation.
    return (intent, next) => {
      if (intent == null || !next || !volume || token !== generation || intent.error) return
      const after = next.model
      let cue
      if (back || intent === false) cue = 'back'
      else if (after.warning && after.warning !== before.warning ||
          intent.kind === 'paint' && after.notice && after.notice !== before.notice) cue = 'error'
      else if (page !== next || typeof intent === 'boolean') cue = 'accept'
      else if (selected !== after.selected || before.itemOffset !== after.itemOffset ||
          action !== after.items?.[after.selected]?.action) cue = 'move'
      if (cue) stream?.play(cue, volume, accepted)
    }
  }
  return {update, begin, cancel, close() { cancel(); return stream?.close() }}
}

// Never improve the percentile by silently ignoring an eligible but inaudible cue.
export function menuTiming(events) {
  const seen = new Set(), onsets = []
  let replaced = 0, cancelled = 0, maxDurationMs = 0
  for (const {sequence,cue,accepted,first,last,outcome} of events) {
    if (!Number.isSafeInteger(sequence) || sequence < 1 || seen.has(sequence) ||
        !cues.includes(cue) || !Number.isFinite(accepted) || accepted < 0)
      throw Error('Invalid or repeated menu cue ' + sequence)
    seen.add(sequence)
    const measured = first != null || last != null
    if (measured && (!Number.isFinite(first) || !Number.isFinite(last) || first < accepted || last < first))
      throw Error('Invalid PCM timestamps for cue ' + sequence)
    if (outcome === 'replaced') { replaced++; continue }
    if (outcome === 'cancelled') { cancelled++; continue }
    if (outcome !== 'played' || !measured) throw Error('Missing complete menu cue ' + sequence)
    onsets.push(first - accepted)
    maxDurationMs = Math.max(maxDurationMs, last - first)
  }
  if (!onsets.length) throw Error('No eligible cue observations.')
  onsets.sort((a,b) => a-b)
  const p95Ms = onsets[Math.ceil(onsets.length * 19 / 20) - 1]
  if (p95Ms > 50) throw Error('Menu onset exceeded 50 ms at p95.')
  if (maxDurationMs >= 60) throw Error('Menu cue duration reached 60 ms.')
  return {eligible:onsets.length, replaced, cancelled, p95Ms, maxDurationMs}
}

// One producer in the controller process. The game runs in its own process
// and never shares this library's device, playhead or cancellation sequence.
export function menuStream({functions: audio, lib}, {offline = false, trace, nextSequence} = {}) {
  const times = new Float64Array(2)
  const bytes = Buffer.from(times.buffer)
  let sequence = 0, current, closed = false
  const next = nextSequence ?? (() => ++sequence)

  function finish(reason) {
    if (!current) return
    const {sequence, cue, accepted, offset} = current
    current = undefined
    if (!trace) return
    const status = audio.sound_menu_trace(sequence, bytes, bytes.length)
    const outcome = status === 2 ? 'played' : reason
    trace({sequence, cue, accepted, outcome, ...(status && {
      first:times[0] + offset, last:times[1] + offset
    })})
  }

  function close() {
    if (closed) return
    closed = true
    try { finish('cancelled') }
    finally { audio.sound_close(); lib.close() }
  }
  try {
    if (audio.sound_menu_start(offline ? 1 : 2) !== 0) {
      close()
      return null
    }
  } catch (error) { close(); throw error }

  function cancel() {
    if (closed) return
    finish('cancelled')
    audio.sound_menu_music(0)
    audio.sound_menu_command(next(), 0, 0)
  }
  function play(cue, volume = 60, accepted = performance.now()) {
    const id = cues.indexOf(cue) + 1
    if (closed || !id || !Number.isInteger(volume) || volume < 0 || volume > 100) return false
    if (!volume || audio.sound_device_changed()) { cancel(); return false }
    finish('replaced')
    // Map the device clock to the controller clock at submission, retaining
    // the accepted key time so worker dispatch counts toward onset.
    const offset = trace ? performance.now() - audio.sound_menu_now() : 0
    const ticket = next()
    if (audio.sound_menu_command(ticket, id, volume)) return false
    current = {sequence:ticket, cue, accepted, offset}
    return true
  }
  function music(level) {
    if (!closed && Number.isInteger(level) && level >= 0 && level <= 100)
      audio.sound_menu_music(level)
  }
  return {play, music, cancel, close, changed: () => !closed && !!audio.sound_device_changed(),
    finish: () => finish('missing')}
}

// Device initialization can block. Returning the owner immediately keeps
// navigation live and drops keys accepted before the output is ready.
export function warmMenuAudio({offline = false, trace} = {}) {
  // Windows workers do not inherit the Unix screen preload. Keep the
  // sealed launch arguments intact and pass only the parent's TTY choice.
  const screen = process.platform === 'win32' && !!process.stderr.isTTY
  const worker = new Worker(new URL(import.meta.url), {workerData:{menuAudio:true, offline, measure:!!trace, screen}})
  const ready = Promise.withResolvers(), done = Promise.withResolvers()
  let active = false, closing = false, suspended = false, generation, music = 0
  // Unlike one-shot cues, the current music setting survives device changes.
  function syncMusic() {
    if (active) worker.postMessage({action:'music', generation, volume:music})
  }
  worker.on('message', message => {
    if (message.event) return trace?.(message.event)
    active = !closing && !suspended && message.ready
    generation = message.generation
    if (music) syncMusic()
    ready.resolve(active)
  })
  worker.on('error', () => { active = false; ready.resolve(false) })
  worker.once('exit', () => { active = false; ready.resolve(false); done.resolve() })
  return {
    ready:ready.promise,
    play(cue, volume = 60, accepted = performance.now()) {
      if (!active || !cues.includes(cue)) return false
      worker.postMessage({action:'play', generation, cue, volume, accepted})
      return true
    },
    music(level) {
      // Pause owns cues even when its background music level is zero.
      if (suspended) {
        suspended = false
        worker.postMessage({action:'resume'})
      }
      if (level === music) return
      music = level
      syncMusic()
    },
    cancel() {
      music = 0
      if (!offline && process.platform === 'win32') {
        // Release buffered WASAPI audio on the worker, including an open
        // still in flight. Do not poll for a new device during gameplay.
        suspended = true
        active = false
        worker.postMessage({action:'suspend'})
      } else if (active) worker.postMessage({action:'cancel', generation})
    },
    finish() { if (active) worker.postMessage({action:'finish', generation}) },
    close() {
      if (!closing) worker.postMessage({action:'close'})
      closing = true
      active = false
      return done.promise
    }
  }
}

// Native invalidation silences the old device immediately. Only the worker
// retries the default route. Keys queued during a slow open belong to the
// previous generation and must not sound on the new device.
export function menuDevice(bind, {offline,trace,report}) {
  let stream, generation = 0, sequence = 0, suspended = false
  const nextSequence = () => ++sequence
  function close() { stream?.close(); stream = null }
  function refresh() {
    if (suspended || stream && !stream.changed()) return
    if (stream) {
      report({ready:false,generation})
      close()
    }
    stream = menuStream(bind(), {offline, trace, nextSequence})
    report({ready:!!stream,generation:++generation})
  }
  function handle({action, generation:owner, cue, volume, accepted}) {
    if (action === 'suspend') { suspended = true; return close() }
    if (action === 'resume') { suspended = false; return refresh() }
    if (!stream || generation !== owner) return
    if (stream.changed()) return refresh()
    if (action === 'music') stream.music(volume)
    if (action === 'play') stream.play(cue, volume, accepted)
    if (action === 'cancel') stream.cancel()
    if (action === 'finish') stream.finish()
  }
  return {refresh, handle, close}
}

if (parentPort && workerData?.menuAudio && import.meta.main) {
  if (workerData.screen) {
    const {screenWarnings} = await import('./cli.mjs')
    screenWarnings()
  }
  const {loadCandidateAudio} = await import('../systems/audio.mjs')
  const device = menuDevice(loadCandidateAudio, {offline:workerData.offline,
    report:state => parentPort.postMessage(state),
    trace:workerData.measure ? event => parentPort.postMessage({event}) : undefined})
  device.refresh()
  const timer = workerData.offline ? null : setInterval(device.refresh, 1000)
  parentPort.on('message', message => {
    if (message.action !== 'close') return device.handle(message)
    clearInterval(timer)
    device.close()
    parentPort.close()
  })
}
