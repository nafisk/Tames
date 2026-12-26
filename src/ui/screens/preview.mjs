const pad=v=>String(Math.floor(v)).padStart(2,'0')
function time(frames,fps) {
  const seconds=frames/fps
  return pad(seconds/60)+':'+pad(seconds%60)+'.'+Math.floor(seconds*10%10)
}

const defaultVolume=60
function status({width, ui, game, info, frames, fps, rate, focused, audioError}) {
  const speed=focused ? rate+'×' : 'Paused'
  const name=game ? 'GBA' : ui.scene ? 'Battle' : 'Field'
  const view=info.box.layout+(info.box.gridAdjusted?' (grid)':'')
  if (info.box.reason) return view+' · '+info.box.reason+'  F Size  D Detach'
  const sound=!game ? '' : audioError ? 'Audio off · M Retry' : ui.muted ? 'Muted · M Unmute' : 'Vol '+(ui.volume??defaultVolume)+'%'
  const action=game ? (rate===4?'Release Space':'Space 4×') : 'V Scene'
  const candidates=[
    [name,time(frames,fps),speed,sound,info.method,view,info.output,action,'H Hide','D Detach'],
    [name,speed,sound,info.method,view,action,'D Detach'],
    [name,speed,sound,view,'D Detach'],
    [speed,sound,'D Detach'],
    [speed,'D Detach'],
    [speed],
  ]
  for (const parts of candidates) {
    const line=parts.filter(Boolean).join('  ')
    if (line.length<=width) return line
  }
  return ''
}

// The controller supplies a snapshot, never a running clock or a renderer.
export function previewFooter(state) {
  const {width, fits, saveError, waitForKey, rate} = state
  const text = saveError ? 'Save failed. Check free space and permissions, then press D to retry.' :
    !fits ? 'Paused · Enlarge pane' :
    waitForKey ? 'Paused · Press any key to play' : status(state)
  return {text: text.slice(0, width), tone: saveError ? 'error' : rate === 4 ? 'fast' : 'normal'}
}
