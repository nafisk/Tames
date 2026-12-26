// The presenter and frame delivery track their own totals. Reports contain
// numbers only, with no retained frame, output buffer or runtime session.
export function videoCounters() {
  let bytes = 0, submitted = 0, skipped = 0, peakPending = 0
  return Object.freeze({
    written(n) { bytes += n },
    pictureBacklog(depth) { peakPending = Math.max(peakPending, depth) },
    submitted() { ++submitted },
    skip(count = 1) { skipped += count },
    report() { return {bytes, submitted, skipped, peakPending} }
  })
}
