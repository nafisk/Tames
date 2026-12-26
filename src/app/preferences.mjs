import {openSettings} from '../data/settings.mjs'
import {viewport} from '../terminal/geometry.mjs'
import {videoOptions} from './launch.mjs'
import {preflight} from '../terminal/video.mjs'
import {doctor} from './doctor.mjs'
import {settingsMenu as settingsPage} from '../ui/screens/settings.mjs'
import {setupMenu} from '../ui/screens/setup.mjs'

// A pane created without a device probe has no audio reading yet.
const measuredAudio = pane => pane?.audio?.status === 'untested' ? undefined : pane?.audio

export async function checkSetup({root, pane, probes, env, liveBuild, back, diagnose = doctor} = {}) {
  const report = await diagnose({root, terminal:pane, probes, env, liveBuild, liveAudio:measuredAudio(pane)})
  return setupMenu({report, back})
}

export async function settingsMenu({play, root, pane, frame, preferences, preview = previewSettings, ...options} = {}) {
  const access = play ? play.preferences : (preferences ?? openSettings({root})).command
  return settingsPage({...options, frame, playing:!!play, legacy:pane?.source !== 'kitty', access,
    previewFor:report => preview(report, pane, frame)})
}

export function previewSettings(settings, pane = {}, frame = {width:240, height:160}) {
  const {video, layout, hideHud} = videoOptions(settings, pane)
  const {columns = 80, rows = 24, pixels, capacity} = pane.state ?? {}
  const boxFor = exact => viewport(Math.max(1, columns), Math.max(1, rows), pixels, layout, hideHud, frame, exact)
  const check = box => preflight({protocol:pane.protocol, video, columns, rows, capacity, reason:pane.reason,
    width:box.pixelWidth, height:box.pixelHeight, sourceWidth:frame.width, sourceHeight:frame.height})
  let box = boxFor(video === 'Sharp')
  let plan = check(box)
  if (box.layout === 'Integer' && plan.video !== 'Sharp') {
    box = boxFor(false)
    plan = check(box)
  }
  if (hideHud && plan.reason)
    return previewSettings({...settings, requested:{...settings.requested, statusRow:true}}, pane, frame)
  const actual = {...settings.actual, layout:box.layout.toLowerCase(), video:plan.video.toLowerCase()}
  const reasons = {...settings.reasons}
  if (box.reason) reasons.layout = box.reason
  if (plan.reason) reasons.video = plan.reason
  if (actual.smooth && (plan.video !== 'Sharp' || box.contentWidth <= frame.width || box.contentHeight <= frame.height)) {
    actual.smooth = false
    reasons.smooth = 'Smoothing needs enlarged Sharp output.'
  }
  const audio = measuredAudio(pane)
  if (audio && audio.status !== 'available') {
    actual.muted = true
    reasons.muted = 'Audio output unavailable. Retry audio.'
  }
  const size = plan.protocol === 'blocks' ? box.width + '×' + box.height + ' cells' : box.contentWidth + '×' + box.contentHeight
  return {box, plan, actual, reasons, size, caption:frame.width + '×' + frame.height + ' → ' + size + ' · ' + plan.video}
}
