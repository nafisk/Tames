#!/usr/bin/env -S node --experimental-ffi
import {createCliRenderer, TextRenderable} from '@opentui/core'
import {styles} from './cells.mjs'
import {display, layouts} from './display.mjs'
import {attach} from './player.mjs'
import {playback, normalFps} from './playback.mjs'

const pad=v=>String(Math.floor(v)).padStart(2,'0')
function time(frames) {
  const seconds=frames/normalFps
  return pad(seconds/60)+':'+pad(seconds%60)+'.'+Math.floor(seconds*10%10)
}

const defaultVolume=60
function status(width, ui, game, info, clock, focused, audioError) {
  const speed=focused ? clock.speed()+'×' : 'Paused'
  const name=game ? 'GBA' : ui.scene ? 'Battle' : 'Field'
  const view=ui.layout ?? 'Fit'
  const keys=game ? 'Arrows  X/Z A/B  A/S L/R  Enter Start  Backspace Select' : 'V Scene'
  const base=styles[ui.style]+'  '+name
  const hints='F Size  H HUD'+(game?'  G Video  P Filter':'')+'  D Detach'
  const sound=!game ? '' : audioError ? 'Audio off · M Retry' : ui.muted ? 'Muted · M Unmute' : 'Vol '+(ui.volume??defaultVolume)+'%'
  const audio=game&&!audioError&&!ui.muted ? sound+'  M Mute' : sound
  const candidates=[
    [base,info.method,view+' '+info.output,time(clock.frames),speed,audio,'1–4 Style',keys,'Space 4×',hints],
    [base,info.method,view+' '+info.output,speed,audio,'1–4 Style',game?'Space 4×':keys,hints],
    [base,info.method,view,speed,sound,hints],
    [base,view,speed,sound,'F Size  D Detach'],
    [speed,sound,'D Detach'],
    [speed,view,'D Detach'],
    [speed],
  ]
  for (const parts of candidates) {
    const line=parts.filter(Boolean).join('  ')
    if (line.length<=width) return line
  }
  return ''
}

export function showPreview(renderer,player={ui:{style:0,scene:0},clock:playback()},live=false,waitForKey=false) {
  const {clock,ui,game}=player
  const screen=display(renderer,game)
  const footer=new TextRenderable(renderer,{position:'absolute',height:1,wrapMode:'none',fg:'#9beac9'})
  renderer.root.add(footer)
  let focused=true, fits=false, lastFooter='', timer, checkpoint, closed=false, saveError=null
  let audioError=0, requestedVolume=0
  function syncSound(retry=false) {
    if(!live||!game||closed)return
    const level=focused&&fits&&!waitForKey&&!ui.muted ? (ui.volume??defaultVolume) : 0
    if(level===requestedVolume&&!retry)return
    requestedVolume=level
    audioError=game.setVolume(level)
  }
  function draw(force=false){
    if(closed)return
    const {width,height}=renderer
    const hideHud=!!ui.hideHud && !saveError && !audioError && !waitForKey && fits && focused
    const info=fits && screen.draw(ui,clock.frames,hideHud,force)
    footer.visible=!hideHud
    if(!hideHud) {
      const text=(saveError?'Save failed. Check free space and permissions, then press D to retry.':
          !fits?'Paused · Enlarge pane':
          waitForKey?'Paused · Press any key to play':
          status(width,ui,game,info,clock,focused,audioError)).slice(0,width)
      if(text!==lastFooter){
        lastFooter=text
        footer.content=text
        footer.fg=saveError?'#ff907e':clock.speed()===4?'#ffc578':'#9beac9'
      }
      footer.left=Math.max(0,Math.floor((width-text.length)/2))
      footer.top=Math.max(0,height-1)
    }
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
    }catch(error){
      process.stderr.write('Could not save session: '+error.message+'\n')
      process.exitCode=1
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
    if(game&&['m','-','+','='].includes(name)){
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
    if(/^[1-4]$/.test(name))ui.style=Number(name)-1
    else if(game&&name==='p'&&!key.repeated)ui.smooth=!ui.smooth
    else if(name==='f'&&!key.repeated)ui.layout=layouts[(layouts.indexOf(ui.layout??'Fit')+1)%layouts.length]
    else if(name==='h'&&!key.repeated)ui.hideHud=!ui.hideHud
    else if(game&&name==='g'&&!key.repeated)screen.nextMode()
    else if(!game&&name==='v'&&!key.repeated)ui.scene=1-ui.scene
    else if(!game&&(name==='left'||name==='up'))ui.style=(ui.style+3)%4
    else if(!game&&(name==='right'||name==='down'))ui.style=(ui.style+1)%4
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

async function main(){
  const arg=process.argv[2]
  if(arg==='--help'||arg==='-h'){
    console.log('Tames — Games for your Terminal\n\ntames [game.gba | --resume | --resume-paused | --preview | --test-rom]\nArrows move. X/Z = A/B. A/S = L/R. Enter starts. Backspace selects.\nM toggles sound. - and + change game volume. P toggles Scale2x in Sharp mode.\nF cycles Fit / Fill / Integer. H toggles the status bar. G cycles Sharp / Fast / Blocks.\nD detaches. Run tames again to resume. Hold Space for 4×. Release for 1×.')
    return
  }
  if(!process.stdout.isTTY || !process.stdin.isTTY)throw Error('Start tames in an interactive terminal such as Rex or Ghostty.')
  const waitForKey=arg==='--resume-paused'
  const player=attach(waitForKey?'--resume':arg)
  if (!player) {
    console.log('Tames — Games for your Terminal\n\nOpen game    tames "path/to/game.gba"\nTry demo     tames --test-rom\nArt preview  tames --preview')
    return
  }
  let renderer,view
  try{
    renderer=await createCliRenderer({
      backgroundColor:'#0e171e',screenMode:'alternate-screen',useMouse:false,
      exitOnCtrlC:true,exitSignals:['SIGINT','SIGTERM','SIGHUP'],
      useKittyKeyboard:{events:true,allKeysAsEscapes:true},kittyImageTransport:'zlib',
    })
    view=showPreview(renderer,player,true,waitForKey)
    process.once('exit',view.finish)
    await renderer.closed
  }finally{
    if(view)view.finish()
    else {renderer?.destroy();player.close()}
  }
}
if(import.meta.main)main().catch(e=>{console.error('tames: '+e.message);process.exitCode=1})
