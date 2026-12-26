import {home} from '../data/root.mjs'
import {playback} from '../runtime/playback.mjs'
import {demoDirectory, openSession} from './session.mjs'

// The two static scenes have no cartridge. The generated diagnostic ROM
// uses the normal game runner and its own storage directory.
export function attachPreview({dir = home, now} = {}) {
  const file = openSession('preview', demoDirectory(dir,'preview'))
  try {
    const saved = file.read()
    const clock = playback({now, start:saved?.frames})
    const ui = {scene:saved?.scene ?? 0}
    if (['Fit','Fill','Integer'].includes(saved?.layout)) ui.layout = saved.layout
    if (saved?.hideHud === true) ui.hideHud = true
    return {clock, ui, save:() => file.save({...ui, frames:clock.frames}), close:() => file.close()}
  } catch (error) {
    file.close()
    throw error
  }
}
