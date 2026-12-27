import {playback, normalFps} from '../../src/runtime/playback.mjs'
import {previewPlayback} from '../../src/diagnostics/preview.mjs'
import {previewFooter} from '../../src/ui/screens/preview.mjs'
import {cellPicture} from '../../src/terminal/view/view.mjs'
import {display, layouts} from '../../src/terminal/display.mjs'

// Adapt OpenTUI's in-memory test input to the same events as terminalInput.
export function showPreview(renderer, player = {ui:{scene:0}, clock:playback()}, live, waitForKey) {
  if (player.game) return showGame(renderer, player, live, waitForKey)
  const picture = cellPicture(renderer)
  const preview = previewPlayback(player, {present:picture.draw, detach:() => renderer.destroy(), live})
  function resize() {
    const size = {width:renderer.width, height:renderer.height, pixels:renderer.resolution}
    preview.invalidate(size)
    preview.resize(size)
  }
  renderer.keyInput.on('keypress', key => preview.input({type:'key', key}))
  renderer.keyInput.on('keyrelease', key => preview.input({type:'key', key:{...key,eventType:'release'}}))
  renderer.on('blur', () => preview.input({type:'focus', focused:false}))
  renderer.on('focus', () => preview.input({type:'focus', focused:true}))
  renderer.on('resize', resize)
  renderer.once('destroy', preview.finish)
  resize()
  return preview
}

// Historical game audio and display checks need synchronous access to the
// virtual renderer. This adapter never opens a terminal or loads a player.
const defaultVolume = 60
function showGame(renderer,player,live,waitForKey) {
  const {clock,ui,game}=player
  const screen=display(renderer,{width:240,height:160,pixels:game.pixels})
  if (player.video === 'fast' || player.video === 'blocks') screen.nextMode()
  if (player.video === 'blocks') screen.nextMode()
  const caption=cellPicture(renderer)
  let focused=true, fits=false, timer, checkpoint, closed=false, saveError=null
  let audioError=0, requestedVolume=0
  function syncSound(retry=false) {
    if(!live||closed)return
    const level=focused&&fits&&!waitForKey&&!ui.muted ? (ui.volume??defaultVolume) : 0
    if(level===requestedVolume&&!retry)return
    requestedVolume=level
    audioError=game.setVolume(level)
  }
  function draw(force=false){
    if(closed)return
    const hideHud=!!ui.hideHud && !saveError && !audioError && !waitForKey && fits && focused
    const info=fits && screen.draw(ui,clock.frames,hideHud,force)
    const footer=hideHud ? null : previewFooter({width:renderer.width, ui, game:true, focused,
      info, frames:clock.frames, fps:normalFps, rate:clock.speed(), audioError, saveError, waitForKey, fits})
    caption.draw({footer})
    return info
  }
  function resize(){
    if(closed)return
    const wasPlaying=fits&&focused
    fits=renderer.width>=12 && renderer.height>=5
    syncSound()
    clock.reset()
    screen.visible(fits)
    draw(true)
    if(wasPlaying&&!fits)save()
  }
  function save(){
    try {
      player.save?.()
      if(saveError){saveError=null;draw()}
      return true
    } catch(e) { saveError=e; draw(); return false }
  }
  function close(){
    closed=true
    clearInterval(timer)
    clearInterval(checkpoint)
    try{screen.dispose()}finally{player.close?.()}
  }
  function finish(){
    if(closed)return
    clock.reset()
    try{
      player.save?.()
    }finally{close()}
  }
  renderer.keyInput.on('keypress',key=>{
    const {name}=key
    if(closed)return
    if(name==='d'||name==='q'||name==='escape'){
      clock.reset()
      if(save()){
        close()
        renderer.destroy()
      }
      return
    }
    if(!focused||!fits)return
    if(waitForKey){
      if(key.repeated)return
      waitForKey=false
      syncSound()
      clock.reset()
      draw()
      return
    }
    if(['m','-','+','='].includes(name)){
      if(name==='m'){
        if(key.repeated)return
        if(!audioError)ui.muted=!ui.muted
      }else{
        const next=(ui.muted?0:ui.volume??defaultVolume)+(name==='-'?-10:10)
        ui.muted=next<=0
        if(!ui.muted)ui.volume=Math.min(100,next)
      }
      syncSound(true)
      draw()
      return
    }
    if(name==='p'&&!key.repeated&&screen.sharp)ui.smooth=!ui.smooth
    else if(name==='f'&&!key.repeated)ui.layout=layouts[(layouts.indexOf(ui.layout??'Fit')+1)%layouts.length]
    else if(name==='h'&&!key.repeated)ui.hideHud=!ui.hideHud
    else if(name==='g'&&!key.repeated)screen.nextMode()
    else {
      clock.key(key,true)
      if(name==='space')draw()
      return
    }
    draw(true)
  })
  renderer.keyInput.on('keyrelease',key=>{
    if(!focused||!fits||closed||waitForKey)return
    clock.key(key,false)
    if(key.name==='space')draw()
  })
  renderer.on('blur',()=>{if(!closed){focused=false;clock.reset();syncSound();draw();save()}})
  renderer.on('focus',()=>{focused=true;syncSound();clock.reset();draw(true)})
  renderer.on('resize',resize)
  renderer.on('capabilities',()=>draw())
  renderer.once('destroy',finish)
  resize()
  clock.reset()
  if(live){
    let painted=0
    timer=setInterval(()=>{
      if(!fits||!focused||closed||waitForKey)return
      clock.tick()
      const now=performance.now()
      if(now-painted>=30){painted=now;draw()}
    },8)
    checkpoint=setInterval(()=>{if((focused&&fits&&!waitForKey)||saveError)save()},5000)
  }
  return {finish,draw}
}
