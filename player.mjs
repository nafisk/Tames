import {existsSync,lstatSync,readFileSync,statSync} from 'node:fs'
import {createHash} from 'node:crypto'
import {join,resolve} from 'node:path'
import {atomic,home,openSession} from './session.mjs'
import {openGame} from './mgba.mjs'
import {testRom} from './test-rom.mjs'
import {playback} from './playback.mjs'

export function attach(arg,{dir=home,now}={}) {
  const last=join(dir,'last.json')
  const resume=!arg||arg==='--resume'
  const previous=resume && existsSync(last)?JSON.parse(readFileSync(last,'utf8')):null
  const path=resume?(previous?.path??'--preview'):arg
  let rom,location=path
  if(path==='--test-rom')rom=testRom()
  else if(path!=='--preview') {
    if(typeof path!=='string'||!path.toLowerCase().endsWith('.gba'))throw Error('Use an uncompressed .gba file, --preview, or --resume.')
    location=resolve(path)
    const info=statSync(location)
    if(!info.isFile()||info.size>32*1024*1024)throw Error('Expected a .gba file up to 32 MiB.')
    rom=readFileSync(location)
  }
  const id=rom?createHash('sha256').update(rom).digest('hex'):'preview'
  if(previous && previous.id!==id)throw Error('The last ROM has changed. Pass a game path explicitly to open another session.')
  const file=openSession(id,dir)
  let game
  try {
    const saved=file.read()
    const ramPath=join(dir,id+'.srm')
    if(rom) {
      // A cold boot would replace the only surviving cartridge save on autosave.
      if(!saved && lstatSync(ramPath,{throwIfNoEntry:false}))
        throw Error('Missing checkpoint. Kept the cartridge save at '+ramPath+'. Back it up and restore the matching .json file before reopening this game.')
      if(saved&&!saved.game)throw Error('Missing game data. Previous checkpoint kept.')
      game=openGame(rom,saved?.game)
    }
    const clock=playback({now,start:saved?.frames,fps:game?.fps,run:game?.run})
    const ui={style:saved?.style??0,scene:saved?.scene??0}
    if (['Fit','Fill','Integer'].includes(saved?.layout)) ui.layout=saved.layout
    if (saved?.hideHud===true) ui.hideHud=true
    if (saved?.smooth===true) ui.smooth=true
    if (saved?.muted===true) ui.muted=true
    if (Number.isInteger(saved?.volume) && saved.volume>0 && saved.volume<=100) ui.volume=saved.volume
    let lastRam
    function save(){
      const snapshot=game?.checkpoint()
      file.save({...ui,frames:clock.frames,game:snapshot})
      if(snapshot && snapshot.ram!==lastRam){
        const ram=game.ram()
        if(ram.length)atomic(ramPath,ram)
        lastRam=snapshot.ram
      }
      // A failed load never takes over the last good resume target.
      atomic(last,JSON.stringify({id,path:location}))
    }
    function close(){
      try{game?.close()}finally{file.close()}
    }
    return {clock,ui,game,save,close,id}
  }catch(e) {
    game?.close()
    file.close()
    throw e
  }
}
