// Historical synchronous writer for v1 compatibility tests only.
import {existsSync,lstatSync,readFileSync} from 'node:fs'
import {join} from 'node:path'
import {readGba} from '../../src/systems/identity.mjs'
import {home} from '../../src/data/root.mjs'
import {atomic, demoDirectory, openSession} from '../../src/diagnostics/session.mjs'
import {openGame} from '../../src/systems/mgba/mgba.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {playback} from '../../src/runtime/playback.mjs'

function lastPersonal(last) {
  if (!existsSync(last)) return null
  const entry = JSON.parse(readFileSync(last, 'utf8'))
  // A v1 demo might share a digest with a personal cartridge. Leave both
  // the old pointer and the original files alone until a personal save.
  if (entry?.path === '--test-rom' || entry?.path === '--preview') return null
  if (typeof entry?.path !== 'string' || typeof entry.id !== 'string')
    throw Error('Invalid last game record. Open a game by path.')
  return entry
}

export function attach(arg,{dir=home,now}={}) {
  const last=join(dir,'last.json')
  const resume=arg===undefined || arg==='--resume'
  const previous=resume ? lastPersonal(last) : null
  if (resume && !previous) {
    if (arg===undefined) return null
    throw Error('No personal game to resume. Open a .gba file first.')
  }
  const demo=arg==='--test-rom' ? 'stripe-v1' : arg==='--preview' ? 'preview' : null
  const personal=demo ? null : readGba(previous?.path ?? arg)
  const rom=personal?.rom ?? (demo==='stripe-v1' ? testRom() : null)
  // Preserve digest-only filenames until the versioned storage migration.
  const id=demo ?? personal.identity.digest
  if(previous && previous.id!==id)throw Error('The last ROM has changed. Pass a game path explicitly to open another session.')
  const storage=demo ? demoDirectory(dir,demo) : dir
  const file=openSession(id,storage)
  let game
  try {
    const saved=file.read()
    const ramPath=join(storage,id+'.srm')
    if(rom) {
      // A cold boot would replace the only surviving cartridge save on autosave.
      if(!saved && lstatSync(ramPath,{throwIfNoEntry:false}))
        throw Error('Missing checkpoint. Kept the cartridge save at '+ramPath+'. Back it up and restore the matching .json file before reopening this game.')
      if(saved&&!saved.game)throw Error('Missing game data. Previous checkpoint kept.')
      game=openGame(rom,saved?.game)
    }
    const clock=playback({now,start:saved?.frames,fps:game?.fps,run:game?.run})
    const ui={scene:saved?.scene??0}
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
      if (personal) atomic(last,JSON.stringify({id,path:personal.location}))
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
