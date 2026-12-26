import {frameDelivery} from '../../src/runtime/frames.mjs'
import {presentFirst} from '../../src/app/startup.mjs'

export function memoryPaint(message) {
  const {action, epoch, paneRevision, sequence, session, branch, geometry, ticket, kind} = message
  const {columns, rows} = message.pane?.state ?? {columns: 80, rows: 24}
  const tiny = columns < 12 || rows < 5
  return {action, epoch, paneRevision, sequence, session, branch, geometry, ticket, kind,
    columns, rows, tiny, accepts: !tiny, submitted: true, actual:{columns, rows, pixels:message.pane?.state?.pixels}}
}

// Headless tests use a memory sink with the same receipt contract. The
// separate PTY checks exercise actual OpenTUI writer completion.
export async function presentToMemory({request, ready}) {
  const delivery = frameDelivery({async request(type, message) {
    if (type !== 'frame' || !message.frame.pixels.length) throw Error('No frame.')
    return memoryPaint(message)
  }})
  return presentFirst({request, ready}, delivery, {pane: {epoch: 1}})
}
