import {frameDelivery} from '../../src/runtime/frames.mjs'
import {presentFirst} from '../../src/app/startup.mjs'

// Headless tests use a memory sink with the same receipt contract. The
// separate PTY checks exercise actual OpenTUI writer completion.
export async function presentToMemory({request, ready}) {
  const delivery = frameDelivery({async request(type, message) {
    const {frame, session, branch, geometry, sequence, ticket} = message
    if (type !== 'frame' || !frame.pixels.length) throw Error('No frame.')
    return {session, branch, geometry, sequence, ticket, submitted: true}
  }})
  return presentFirst({request, ready}, delivery, {pane: {epoch: 1}})
}
