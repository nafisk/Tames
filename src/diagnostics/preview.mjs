import {normalFps} from '../runtime/playback.mjs'
import {layouts, viewport} from '../terminal/geometry.mjs'
import {openMeasuredTerminal} from '../terminal/session.mjs'
import {previewFooter} from '../ui/screens/preview.mjs'
import {previewCells} from './scenes.mjs'

// Keep the historic scene controls and checkpoint format. The only output
// is a plain picture for the same supervised view used during play.
export function previewPlayback(player, {present, detach, live = false}) {
  const {ui, clock} = player
  let focused = true, fits = false, closed = false, saveError = false, started = false
  let pane, last, timer, checkpoint
  function draw(force = false) {
    if (closed || !pane) return
    const {width, height, pixels} = pane
    const hide = ui.hideHud && fits && focused && !saveError
    let box = fits ? viewport(width, height, pixels, ui.layout, hide) : null
    if (box?.layout === 'Integer') box = viewport(width, height, pixels, ui.layout, hide, undefined, false)
    const info = box && {box, method:'Blocks', output:box.width+'×'+box.height+' cells'}
    const footer = hide ? null : previewFooter({width, fits, ui, info, focused, saveError,
      frames:clock.frames, fps:normalFps, rate:clock.speed()})
    const tick = Math.floor(clock.frames / 12)
    if (!force && tick === last?.tick && footer?.text === last.footer?.text &&
        footer?.tone === last.footer?.tone) return
    const cells = box && (force || tick !== last?.tick ? previewCells(ui.scene, clock.frames) : last.cells)
    last = {tick, cells, footer}
    present({width, height, box, cells, footer})
  }
  function save() {
    const failed = saveError
    try { player.save?.(); saveError = false }
    catch { saveError = true }
    if (failed !== saveError) draw(true)
    return !saveError
  }
  function close() {
    closed = true
    clearInterval(timer)
    clearInterval(checkpoint)
    player.close?.()
  }
  function finish() {
    if (closed) return
    clock.reset()
    try { if (started) player.save?.() }
    catch {
      throw Object.assign(Error('Preview checkpoint failed.'),
        {publicMessage:'Could not save session. Check free space and permissions.'})
    } finally { close() }
  }
  function input(event) {
    if (closed) return
    if (event.type === 'focus') {
      focused = event.focused
      clock.reset()
      // On focus-in the measured session invalidates and repaints once
      // the new pane is known. Never send the old size ahead of that check.
      if (!focused || !live) draw(true)
      if (!focused) save()
      return
    }
    if (event.type !== 'key') return
    const {key} = event
    const down = key.eventType !== 'release'
    if (down && key.ctrl && key.name === 'c') {
      try { finish() } finally { detach() }
      return
    }
    if (down && ['d','q','escape'].includes(key.name)) {
      clock.reset()
      if (save()) { close(); detach() }
      return
    }
    if (!focused || !fits || !pane) return
    if (down && !key.repeated && key.name === 'f') {
      ui.layout = layouts[(layouts.indexOf(ui.layout ?? 'Fit') + 1) % layouts.length]
    } else if (down && !key.repeated && key.name === 'h') ui.hideHud = !ui.hideHud
    else if (down && !key.repeated && key.name === 'v') ui.scene = 1 - ui.scene
    else {
      clock.key(key, down)
      if (key.name === 'space') draw()
      return
    }
    draw(true)
  }
  function invalidate({width, height}) {
    if (closed) return
    const wasPlaying = focused && fits
    pane = last = undefined
    fits = width >= 12 && height >= 5
    clock.reset()
    if (wasPlaying && !fits) save()
  }
  function resize(size) {
    if (closed) return
    started = true
    pane = size
    fits = size.width >= 12 && size.height >= 5
    clock.reset()
    draw(true)
  }
  if (live) {
    timer = setInterval(() => {
      if (!focused || !fits || !pane) return
      clock.tick()
      draw()
    }, 1000 / 30)
    checkpoint = setInterval(() => { if (focused && fits && pane || saveError) save() }, 5000)
  }
  return {input, invalidate, resize, draw, finish}
}

export async function launchPreview(player, open = openMeasuredTerminal) {
  let owner, active, pending, previous
  const preview = previewPlayback(player, {live:true, present, detach() {
    // A final key can arrive in the same read as several picture edits.
    // The active write may drain, but nothing may follow the close request.
    pending = undefined
    owner.pane.stop()
    owner.close()
  }})
  // A slow writer owns one request. Keep only the newest complete model
  // behind it, including a scene change followed by a footer update.
  async function present(model) {
    if (active) { pending = model; return }
    active = true
    try {
      while (model) {
        const cells = model.cells === previous ? undefined : model.cells
        await owner.view.request('cells', {...model, cells})
        previous = model.cells
        model = pending
        pending = undefined
      }
    } catch {
      pending = undefined
      owner.force('view')
    } finally { active = false }
  }
  try {
    owner = await open({onInput:preview.input, pane:{
      audio:() => ({status:'untested'}),
      invalidate(epoch, reason, size) {
        pending = undefined
        preview.invalidate(size)
      },
      report({state}) {
        preview.resize({width:state.columns, height:state.rows, pixels:state.pixels})
      }
    }})
    // Reports start playback. Measurement errors and lost output both
    // reach the same completion, after the supervisor releases raw mode.
    const {clean, reason} = await owner.closed
    if (!clean || ['measurement', 'input', 'view'].includes(reason)) throw Error('Preview stopped.')
  } finally {
    preview.finish()
  }
}
