import {readFileSync} from 'node:fs'

// This is the tested limit of the pinned renderer, independent of whether
// a particular session advertises a larger atomic write.
function installedLimit() {
  try {
    const manifest = new URL('./package.json', import.meta.resolve('@opentui/core'))
    if (JSON.parse(readFileSync(manifest, 'utf8')).version === '0.9.19') return 8_323_072
  } catch {}
  return 0
}
export const rendererLimit = installedLimit()
const positive = n => Number.isSafeInteger(n) && n > 0

export function imageBytes(protocol, width, height, alpha = false) {
  if (![width, height].every(positive) || width * height > 1_500_000) return Infinity
  if (protocol === 'kitty') {
    // RGB24 or RGBA32, zlib expansion allowance, padded base64, APC headers.
    const bytes = width * height * (alpha ? 4 : 3)
    const encoded = 4 * Math.ceil((bytes + Math.ceil(bytes / 100) + 64) / 3)
    return encoded + 128 * Math.ceil(encoded / 4096)
  }
  if (protocol === 'sixel') {
    // Worst case per six-row band: every color plane spans the pane.
    // Allow even a separate repeat control per column, plus selectors,
    // carriage returns, palette definitions and raster attributes.
    return 16384 + Math.ceil(height / 6) * 256 * (4 * width + 16)
  }
  return Infinity
}

// One reserve for the entire terminal submission, even with several images.
export function imageBudget({columns, rows, capacity, limit = rendererLimit}) {
  if (![capacity, limit, columns, rows].every(positive)) return null
  const reserve = 65536 + 64 * columns * rows
  return {reserve, available:Math.min(capacity, limit, rendererLimit) - reserve}
}

export function preflight({protocol, video, columns, rows, capacity, limit = rendererLimit,
  width, height, sourceWidth, sourceHeight, reason}) {
  const blocks = reason => ({protocol: 'blocks', video: 'Blocks', reason, bytes: 0})
  if (video === 'Blocks') return blocks('')
  if (protocol !== 'kitty' && protocol !== 'sixel') return blocks(reason || 'Graphics unavailable')
  const budget = imageBudget({columns, rows, capacity, limit})
  if (!budget) return blocks('Unknown output limit')
  const {reserve, available} = budget
  const sharp = imageBytes(protocol, width, height)
  const native = imageBytes(protocol, sourceWidth, sourceHeight)
  if (video === 'Sharp' && sharp <= available)
    return {protocol, video, reason: '', bytes: reserve + sharp}
  if (protocol === 'sixel' && (width !== sourceWidth || height !== sourceHeight))
    return blocks(video === 'Fast' ? 'Sixel scales on host' : 'Sixel size limit')
  if (native <= available && (video === 'Fast' || native < sharp))
    return {protocol, video: 'Fast', reason: video === 'Fast' ? '' :
      width && height ? 'size limit' : 'unmeasured pane', bytes: reserve + native}
  return blocks('Image size limit')
}

// Acknowledgment covers writer completion, including delayed image data.
// It cannot prove that a terminal displayed an accepted transfer.
export async function submitPicture({renderer, state, before, failed, timeout = 900,
  windows = process.platform === 'win32'}) {
  let deadline, expired = false
  async function submit() {
    for (let attempt = 0; attempt < 4; ++attempt) {
      try {
        renderer.requestRender()
        await renderer.idle()
      } catch (error) {
        // Let the presenter try Blocks once. A dead writer still cannot acknowledge it.
        if (windows) return false
        throw error
      }
      if (expired) return false
      const after = state()
      if (failed() || after.droppedFrames !== before.droppedFrames || after.droppedFrameBytes)
        return false
      if (!after.framePending && !after.imageUploadsPending && after.frameCount > before.frameCount)
        return true
    }
    return false
  }
  // An ordinary redraw owns its one delivery slot until the native writer
  // finishes. The supervisor can still retire the view during shutdown.
  if (timeout === null) return submit()
  try {
    return await Promise.race([submit(), new Promise(resolve => {
      deadline = setTimeout(() => resolve(false), timeout)
    })])
  } finally { expired = true; clearTimeout(deadline) }
}
