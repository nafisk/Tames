import {Worker, parentPort, workerData} from 'node:worker_threads'

const cues = ['move','accept','back','error']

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
export function menuStream({functions: audio, lib}, {offline = false, trace} = {}) {
  const times = new Float64Array(2)
  const bytes = Buffer.from(times.buffer)
  let sequence = 0, current, closed = false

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
    audio.sound_menu_command(++sequence, 0, 0)
  }
  function play(cue, volume = 60, accepted = performance.now()) {
    const id = cues.indexOf(cue) + 1
    if (closed || !id || !Number.isInteger(volume) || volume < 0 || volume > 100) return false
    if (!volume || audio.sound_device_changed()) { cancel(); return false }
    finish('replaced')
    // Map the device clock to the controller clock at submission, retaining
    // the accepted key time so worker dispatch counts toward onset.
    const offset = trace ? performance.now() - audio.sound_menu_now() : 0
    if (audio.sound_menu_command(++sequence, id, volume)) return false
    current = {sequence, cue, accepted, offset}
    return true
  }
  return {play, cancel, close, finish: () => finish('missing')}
}

// Device initialization can block. Returning the owner immediately keeps
// navigation live and drops keys accepted before the output is ready.
export function warmMenuAudio({offline = false, trace} = {}) {
  const worker = new Worker(new URL(import.meta.url), {workerData:{menuAudio:true, offline, measure:!!trace}})
  const ready = Promise.withResolvers(), done = Promise.withResolvers()
  let active = false, closing = false
  worker.on('message', message => {
    if (message.event) return trace?.(message.event)
    active = !closing && message.ready
    ready.resolve(active)
  })
  worker.on('error', () => { active = false; ready.resolve(false) })
  worker.once('exit', () => { active = false; ready.resolve(false); done.resolve() })
  return {
    ready:ready.promise,
    play(cue, volume = 60, accepted = performance.now()) {
      if (!active || !cues.includes(cue)) return false
      worker.postMessage({action:'play', cue, volume, accepted})
      return true
    },
    cancel() { if (active) worker.postMessage({action:'cancel'}) },
    finish() { if (active) worker.postMessage({action:'finish'}) },
    close() {
      if (!closing) worker.postMessage({action:'close'})
      closing = true
      active = false
      return done.promise
    }
  }
}

if (parentPort && workerData?.menuAudio && import.meta.main) {
  const {loadCandidateAudio} = await import('../systems/audio.mjs')
  const stream = menuStream(loadCandidateAudio(), {offline:workerData.offline,
    trace:workerData.measure ? event => parentPort.postMessage({event}) : undefined})
  parentPort.postMessage({ready:!!stream})
  if (!stream) parentPort.close()
  else parentPort.on('message', ({action, cue, volume, accepted}) => {
    if (action === 'play') stream.play(cue, volume, accepted)
    if (action === 'cancel') stream.cancel()
    if (action === 'finish') stream.finish()
    if (action === 'close') { stream.close(); parentPort.close() }
  })
}
