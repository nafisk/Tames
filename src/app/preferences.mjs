import {openSettings} from '../data/settings.mjs'
import {viewport} from '../terminal/geometry.mjs'
import {videoOptions} from './launch.mjs'
import {preflight} from '../terminal/video.mjs'
import {doctor} from './doctor.mjs'
import {menuSizePlan} from '../ui/layouts/layout.mjs'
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
  const {video, layout, hideHud, smooth} = videoOptions(settings, pane)
  const {columns = 80, rows = 24, pixels, capacity} = pane.state ?? {}
  function measure(hidden, mode = layout, exact = video === 'Sharp') {
    const box = viewport(Math.max(1, columns), Math.max(1, rows), pixels, mode, hidden, frame, exact)
    const plan = preflight({protocol:pane.protocol, video, columns, rows, capacity,
      reason:pane.reason?.split(' · ')[0], width:box.pixelWidth, height:box.pixelHeight,
      sourceWidth:frame.width, sourceHeight:frame.height})
    if (box.layout === 'Integer' && plan.video !== 'Sharp') return measure(hidden, mode, false)
    return {box, plan}
  }
  // The display reserves a row for a renderer notice. A layout warning
  // alone makes the footer visible without resizing the picture.
  const first = measure(hideHud)
  const notice = hideHud && first.plan.reason
  const {box, plan} = notice ? measure(false) : first
  const actual = {...settings.actual, layout:box.layout.toLowerCase(), video:plan.video.toLowerCase(),
    statusRow:!hideHud || !!notice || !!box.reason,
    smooth:smooth && plan.video === 'Sharp' && box.contentWidth > frame.width && box.contentHeight > frame.height}
  const reasons = {...settings.reasons}
  for (const field of ['layout', 'video', 'statusRow', 'smooth']) delete reasons[field]
  if (Object.hasOwn(settings.actual, 'menuSize') || Object.hasOwn(settings.requested ?? {}, 'menuSize')) {
    const sizePlan = menuSizePlan(settings.requested?.menuSize ?? settings.actual?.menuSize, {
      columns, rows, protocol:pane.protocol ?? 'blocks',
      color:!process.env.NO_COLOR, hasPixels:Boolean(pixels)
    })
    actual.menuSize = sizePlan.effective
    delete reasons.menuSize
    if (sizePlan.reason) reasons.menuSize = sizePlan.reason
  }
  // Settings already identifies the active layout before the explanation.
  if (box.reason) reasons.layout = box.reason.replace(/^Fit · /, '')
  if (plan.reason) reasons.video = graphicsReason(plan.reason)
  if (hideHud && actual.statusRow) reasons.statusRow = notice ? graphicsReason(notice) : reasons.layout
  if (smooth && !actual.smooth) reasons.smooth = 'Smoothing needs enlarged Sharp output.'
  const audio = measuredAudio(pane)
  if (audio && audio.status !== 'available') {
    actual.muted = true
    reasons.muted = 'Audio output unavailable. Retry audio.'
  }
  const size = plan.protocol !== 'blocks' && box.pixelWidth
    ? box.contentWidth + '×' + box.contentHeight : box.width + '×' + box.height + ' cells'
  const integerAvailable = video === 'Sharp' &&
    (layout === 'Integer' ? box : measure(hideHud, 'Integer').box).layout === 'Integer'
  const caption = [box.layout, plan.video, actual.smooth && 'Smooth'].filter(Boolean).join(' · ')
  return {box, plan, actual, reasons, size, integerAvailable, caption}
}

function graphicsReason(reason) {
  if (reason === 'Sixel scales on host') return 'Fast scaling unavailable'
  if (reason === 'Sixel size limit' || reason === 'size limit') return 'Image size limit'
  return reason
}

let calibration
export function calibrationFrame() {
  if (calibration) return calibration
  const width = 240, height = 160
  const pixels = new Uint32Array(width * height)
  const navy = 0xff111b31, grid = 0xff304561, white = 0xfffff5dc
  const ramp = [0xffffdc82, 0xffff9b70, 0xffff708d, 0xffd78aec,
    0xff918bff, 0xff69afff, 0xff50dcdf, 0xff95f2c3]
  for (let y = 0; y < height; ++y) {
    const dy = Math.abs(y + 0.5 - height / 2)
    for (let x = 0; x < width; ++x) {
      const dx = Math.abs(x + 0.5 - width / 2)
      const radius = Math.hypot(dx, dy)
      const stripe = dx - dy - 52
      let ink = dx % 20 < 1 || dy % 20 < 1 ? grid : navy
      if (dx >= 118 || dy >= 78) ink = dx >= 104 && dy >= 64 ? white : grid
      else if (dx < 104 && dy >= 48 && dy < 64) {
        const band = Math.floor((x - 16) / 26)
        ink = y < 80 ? ramp[band] : 0xff000000 + 0x010101 * (16 + 32 * band)
      } else if (dy < 24 && stripe >= 0 && stripe < 36 && stripe % 12 < 6) {
        ink = ramp[2 + Math.floor(stripe / 12)]
      } else if (radius < 38) {
        ink = radius >= 35 ? ramp[6] : navy
        if (Math.abs(dx + dy - 22) < 2) ink = ramp[0]
        if (Math.min(dx, dy) < 1 && Math.max(dx, dy) < 12) ink = white
      }
      pixels[y * width + x] = ink
    }
  }
  calibration = {id:'settings-calibration', width, height, aspect:width / height, pixels}
  return calibration
}
