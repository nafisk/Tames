import {editSettingsV2, resolveSettingsV2} from '../data/settings.mjs'
import {settingsMenu as settingsPage} from '../ui/screens/settings.mjs'
import {calibrationFrame, previewSettings} from './preferences.mjs'
import {menuSettings} from './settings-owner.mjs'

// Resolve an edit against the same sparse layers as the writer. A preview
// never updates the disk stamp or claims that a settings write succeeded.
function predict(report, {scope, field, value}, flags, registry) {
  const {system, choices} = report
  const layers = Object.fromEntries(Object.entries(choices).map(([id, choice]) => [id,choice.overrides]))
  const overrides = editSettingsV2(layers, {scope, system, registry, changes:{[field]:value}})
  layers[scope] = overrides
  const view = resolveSettingsV2({...layers,flags}, {}, system, registry)
  const next = {...choices}
  for (const [key,choice] of Object.entries(choices)) {
    const through = key === 'user' ? {user:layers.user} : layers
    next[key] = {...choice, overrides:layers[key], values:resolveSettingsV2(through,{},system,registry).requested}
  }
  return {...report, ...view, choices:next}
}

// Injected only by the candidate. Home owns a menu writer. Pause borrows
// the session's writer and frozen frame and never starts another player.
export async function candidateSettings({root, pane, play, frame, flags = {}, system = 'gba',
  create = menuSettings, registry, redraw, windows = process.platform === 'win32', ...options}) {
  let page, closing, measurement = 0
  const writer = !play && create({root, system, flags}, (report, event) => {
    if (!closing && event?.external) page?.sync?.(report)
  })
  const access = play ? play.preferences : writer.command
  const image = play ? frame : calibrationFrame()
  async function recheck(nextPane, active = page) {
    const id = ++measurement
    pane = nextPane
    await page.drain?.()
    if (closing || id !== measurement) return
    const report = await access({op:'focus'})
    if (!closing && id === measurement) page.sync?.(report, {active})
  }
  function close() {
    closing ??= Promise.resolve(page?.drain?.()).then(() => writer && writer.close())
    return closing
  }
  try {
    return await settingsPage({...options, playing:!!play, legacy:pane.source !== 'kitty',
      speeds:play?.info?.speeds ?? registry?.profile(system).speeds,
      access, frame:() => pane.protocol === 'blocks' ? undefined : image,
      previewFor(report) {
        const preview = previewSettings(report, pane, image)
        // A live failure can follow a successful probe or outlast a resize.
        if (windows && play?.audio?.failed) {
          preview.actual.muted = true
          preview.reasons.muted = 'Playing silently. Choose Retry audio in Pause.'
        }
        return preview
      },
      project:(report, change) => predict(report, change, flags, registry),
      attach(next) {
        page = next
        return Object.assign(page, {close, recheck})
      },
      redraw(previous, next) { if (!closing) redraw?.(previous, next) }})
  } catch (error) {
    await close()
    throw error
  }
}
