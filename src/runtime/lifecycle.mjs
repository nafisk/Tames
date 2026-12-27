// The runner owns pause state. UI actions can remove only their own reason.
// The first picture must be acknowledged even for a normal, unpaused open.
export function lifecycle(runner, {resumePaused = false, resetAudio = () => {}, control} = {}) {
  const reasons = new Set(['present'])
  if (resumePaused) reasons.add('wake')

  function status() {
    return {...runner.status(), reasons: [...reasons]}
  }
  function sync(at, resize = false) {
    if (reasons.size) runner.pause(undefined, at)
    else runner.resume(undefined, at)
    // Playable resizes clear old key edges. Keep the primed output unless
    // play pauses or the runner itself changes speed.
    if (!resize || reasons.size) resetAudio(reasons.size > 0)
  }
  sync()

  function change(reason, hold) {
    if (hold === reasons.has(reason)) return false
    if (hold) reasons.add(reason)
    else reasons.delete(reason)
    if (reason === 'blur' || reason === 'tiny') reasons.add('wake')
    return true
  }

  function event(type, details = {}) {
    let changed = false
    switch (type) {
      case 'presented': changed = change('present', false); break
      case 'blur': changed = change('blur', true); break
      case 'focus': changed = change('blur', false); break
      case 'resize': {
        const {columns, rows} = details
        if (![columns, rows].every(n => Number.isSafeInteger(n) && n >= 0))
          throw RangeError('Invalid terminal size.')
        change('tiny', columns < 12 || rows < 5)
        changed = true // Every resize invalidates the previous key state.
        break
      }
      case 'menu': changed = change('menu', true); break
      case 'back': changed = change('menu', false); break
      case 'resume':
        if (!details.repeated && reasons.has('menu')) {
          changed = change('menu', false)
          if (reasons.size === 1) reasons.delete('wake')
        }
        break
      case 'restore': changed = change('restore', true); break
      case 'restored': changed = change('restore', false); break
      case 'saveFailed':
        changed = change('storage', true)
        reasons.add('wake')
        break
      case 'resolved': changed = change('storage', false); break
      case 'switch': changed = change('switch', true); break
      case 'cancelSwitch': changed = change('switch', false); break
      case 'detach': changed = change('shutdown', true); break
      case 'cancelDetach': changed = change('shutdown', false); break
      default: throw RangeError('Unknown session event.')
    }
    if (changed) sync(details.at, type === 'resize')
    return status()
  }

  function key(edge) {
    // A control key can bypass the gameplay queue, but never its clock
    // boundary. A delayed press must not wake a newly presented screen.
    if (!runner.currentInput(edge.at)) return 'ignored'
    const fresh = edge.down === true && !edge.repeated
    if (fresh && (edge.action === 'menu' || edge.action === 'detach')) {
      event(edge.action, edge)
      return edge.action
    }
    if (reasons.size === 1 && reasons.has('wake') && fresh) {
      reasons.delete('wake')
      sync(edge.at)
      return 'consumed'
    }
    if (reasons.size) return 'paused'
    if (['menu', 'detach', 'wake'].includes(edge.action)) return 'ignored'
    if (control?.(edge, fresh)) return 'control'
    return runner.post(edge) ? 'posted' : 'ignored'
  }

  return Object.freeze({status, event, key})
}
