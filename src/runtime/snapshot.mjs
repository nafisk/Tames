import {checkGenerationCapture, expect, modeFields, modeMetadata} from '../contracts/records.mjs'
import {timedCapture} from '../contracts/snapshot.mjs'
import {saveProfile} from '../systems/mgba/compat.mjs'

export function captureMoment(session, timing, lookup = saveProfile) {
  const capture = timedCapture(session.capture(), timing)
  if (!capture.game) return capture
  const rules = lookup(capture.game.system, capture.build)
  if (rules.modes) {
    // Read the effective mode before another step can change it. A driver
    // supplying mode metadata must agree with the whole description.
    const info = session.describe()
    expect(capture.width === info.width && capture.height === info.height, 'dimensions')
    if (modeFields.some(key => Object.hasOwn(capture, key)))
      expect(modeFields.every(key => capture[key] === info[key]), 'capture mode')
    else Object.assign(capture, modeMetadata(info))
  }
  checkGenerationCapture(capture, capture.game, () => rules)
  return capture
}
