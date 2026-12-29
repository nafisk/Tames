const positive = value => Number.isSafeInteger(value) && value > 0
const revision = value => Number.isSafeInteger(value) && value >= 0

// Adapters resolve row padding and repeats before IPC. The view receives
// one complete, packed picture with its own display aspect.
export function isPackedPicture(frame) {
  const {width, height, aspect, pixels, stride = width} = frame ?? {}
  return positive(width) && width <= 4096 && positive(height) && height <= 4096 &&
    width * height <= 4194304 && stride === width &&
    Number.isFinite(aspect) && aspect > 0 && aspect <= 64 &&
    pixels instanceof Uint32Array && !(pixels.buffer instanceof SharedArrayBuffer) &&
    pixels.length === width * height
}

// Completion is independent of how many bytes changed. Even an identical
// surface needs a fresh receipt for the operation that owns input now.
function completed(pending, receipt, action) {
  return pending?.action === action && receipt?.action === action &&
    positive(pending.sequence) && receipt.sequence === pending.sequence &&
    positive(pending.epoch) && receipt.epoch === pending.epoch &&
    revision(pending.paneRevision) && receipt.paneRevision === pending.paneRevision &&
    receipt.submitted === true && receipt.tiny === false && !receipt.failed && !receipt.skipped &&
    Number.isSafeInteger(receipt.columns) && receipt.columns >= 12 &&
    Number.isSafeInteger(receipt.rows) && receipt.rows >= 5
}

// A clipped but visible screen may still allow Escape.
export function acceptsScreen(pending, receipt, state) {
  if (!completed(pending, receipt, 'screen') || typeof receipt.accepts !== 'boolean') return false
  const {actual, columns, rows} = receipt
  if (actual?.columns !== columns || actual.rows !== rows) return false
  return !state || (state.columns === columns && state.rows === rows &&
    (!state.pixels || (state.pixels.width === actual.pixels?.width && state.pixels.height === actual.pixels?.height)))
}

// The IPC command number is the ticket. The view sequence is reserved
// separately, before the runner returns any pixels.
export function firstPresentation({session, branch, sequence:ticket}, {geometry, epoch, paneRevision, sequence, state}) {
  return {action:'frame', kind:'first', session, branch, geometry, ticket, epoch, paneRevision, sequence,
    pane:{epoch:paneRevision, state}}
}

export function acceptsPresentation(pending, receipt) {
  if (!completed(pending, receipt, 'frame') || receipt.accepts !== true) return false
  if (pending.pane && pending.pane.epoch !== pending.paneRevision) return false
  const state = pending.pane?.state
  return (!state || state.columns === receipt.columns && state.rows === receipt.rows) &&
    typeof pending.session === 'string' && !!pending.session && receipt.session === pending.session &&
    typeof pending.branch === 'string' && !!pending.branch && receipt.branch === pending.branch &&
    ['first', 'ordinary', 'error'].includes(pending.kind) && receipt.kind === pending.kind &&
    pending.geometry === pending.paneRevision && receipt.geometry === pending.geometry &&
    positive(pending.ticket) && receipt.ticket === pending.ticket
}
