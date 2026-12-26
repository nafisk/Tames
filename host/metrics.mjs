// All-time totals and fixed buckets. No history of keys, paths, frames or
// sound buffers. Materialize reports on request, never on a frame tick.
function duration() {
  const bounds = [1, 2, 4, 8, 12, 16, 20, 25, 33, 50, 100, 250, 500, 1000]
  const counts = new Float64Array(bounds.length + 1)
  let total = 0, count = 0, max = 0
  return {
    add(ms) {
      let i = 0
      while (i < bounds.length && ms > bounds[i]) ++i
      ++counts[i]
      ++count
      total += ms
      if (ms > max) max = ms
    },
    report() {
      let need = Math.ceil(count * 0.95), i = 0
      while (need > counts[i]) need -= counts[i++]
      return {count, meanMs: count ? total / count : 0, maxMs: max,
        p95UpperMs: count ? Math.min(max, bounds[i] ?? max) : 0}
    }
  }
}

export function measurements() {
  const latency = duration(), wall = duration(), saveTime = duration()
  let steps = 0, pairs = 0, late = 0, activeMs = 0, fastMs = 0, peakSaves = 0, replaced = 0
  let lastPCM, maxPCMGapMs = 0
  let bytes = 0, submitted = 0, skipped = 0, peakPictures = 0, failed = 0
  return Object.freeze({
    interval(ms, speed) { activeMs += ms; if (speed === 4) fastMs += ms },
    step(samples) {
      ++steps
      pairs += samples.length / 2
      if (!samples.length) return
      const at = performance.now()
      if (lastPCM !== undefined) maxPCMGapMs = Math.max(maxPCMGapMs, at - lastPCM)
      lastPCM = at
    },
    applied(edge, now) {
      latency.add(Math.max(0, edge.sampledAt - edge.at))
      wall.add(Math.max(0, now - edge.at))
      if (edge.late) ++late
    },
    saveBacklog(depth) { peakSaves = Math.max(peakSaves, depth) },
    save(ms, outcome) {
      if (outcome === 'committed') saveTime.add(ms)
      else if (outcome === 'superseded') ++replaced
      else if (outcome === 'failed') ++failed
    },
    written(n) { bytes += n },
    pictureBacklog(depth) { peakPictures = Math.max(peakPictures, depth) },
    submitted() { ++submitted },
    skip(count = 1) { skipped += count },
    report(audio) {
      return {
        game: {steps, activeMs, fastMs, stereoPairs: pairs, maxPCMGapMs},
        input: {sample: latency.report(), elapsed: wall.report(), late},
        saves: {committed: saveTime.report(), peakPending: peakSaves, replaced, failed},
        video: {bytes, submitted, skipped, peakPending: peakPictures},
        audio: audio ? {...audio} : null
      }
    }
  })
}

// The pinned OpenTUI driver writes fd 1 from a native thread, bypassing
// stdout.write. Observe completed byte counts only in the opt-in measurement
// process. Leave the writer, its scheduling, and all return values intact.
export function measureWriter(writer, metrics) {
  const lib = writer.renderLib, target = writer.session
  const names = ['sessionPostStdout', 'sessionDrainStdout', 'sessionCompleteOutput']
  if (!names.every(name => typeof lib[name] === 'function')) throw Error('Unmeasurable terminal driver.')
  const originals = names.map(name => Object.getOwnPropertyDescriptor(lib, name))
  for (const name of names) {
    const method = lib[name]
    lib[name] = function(context, session, ...args) {
      const result = method.call(this, context, session, ...args)
      if (session === target) {
        if (name === 'sessionCompleteOutput') {
          if (args[1]) metrics.written(args[0].byteCount)
        } else metrics.written(name === 'sessionPostStdout' ? result.written : result)
      }
      return result
    }
  }
  return () => names.forEach((name, i) => {
    if (originals[i]) Object.defineProperty(lib, name, originals[i])
    else delete lib[name]
  })
}
