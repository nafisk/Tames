import {timedCapture} from '../contracts/snapshot.mjs'

export function captureMoment(session, timing) {
  return timedCapture(session.capture(), timing)
}
