const positive = value => Number.isSafeInteger(value) && value > 0
const revision = value => Number.isSafeInteger(value) && value >= 0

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
