// Read-only timing study. Run from a built tree with node --experimental-ffi docs/measure.mjs.
// No audio device, user files, terminal output transport, or real-time scheduling.
import {createTestRenderer} from '@opentui/core/testing'
import {display} from '../display.mjs'
import {field} from '../field.mjs'
import {openGame} from '../mgba.mjs'
import {testRom} from '../test-rom.mjs'

const warmup=10, samples=60
console.log('Preparation only · no terminal writes or live audio. Run metrics.test.mjs for PTY and runner checks.')
async function measure(name, operation) {
  const times=[]
  for (let i=0;i<warmup+samples;i++) {
    const start=performance.now()
    await operation(i)
    if (i>=warmup) times.push(performance.now()-start)
  }
  times.sort((a,b)=>a-b)
  const quantile=p=>times[Math.ceil(samples*p)-1].toFixed(2)
  console.log(name.padEnd(25), 'median', quantile(.50), 'ms    p95', quantile(.95), 'ms')
}

const game=openGame(testRom())
try {
  game.run(4,0)
  await measure('Step 1 frame',()=>game.run(1,0))
  await measure('Step 4 frames',()=>game.run(4,0,4))
  await measure('Encode checkpoint',()=>game.checkpoint())
} finally {game.close()}

// Pan an original 120×80 field doubled onto the GBA raster. Change the
// scene every draw so duplicate detection cannot skip the workload.
const source=field().flat().map(c=>parseInt(c.slice(1),16))
const frames=Array.from({length:8},(_,shift)=>new Uint32Array(240*160).map((_,i)=>
  source[Math.floor(i/480)*120+((i%240+shift)%240>>1)]))
const pixels=new Uint32Array(240*160)
const view=await createTestRenderer({width:209,height:56})
const {renderer}=view
const caps={kitty_graphics:true}
Object.defineProperty(renderer,'resolution',{get:()=>({width:1672,height:896})})
Object.defineProperty(renderer,'capabilities',{get:()=>caps})
const screen=display(renderer,{pixels})
let sequence=0, activeMode=0
try {
  for (const [label,style,smooth,mode,expected] of [
    ['Sharp',0,false,0,'Kitty Sharp'],['Sharp + Scale2x',0,true,0,'Kitty Sharp Scale2x'],
    ['Fast',0,false,1,'Kitty Fast'],['Blocks',0,false,2,'Blocks'],['Midnight',3,false,2,'Blocks'],
  ]) {
    while (activeMode<mode) {
      screen.nextMode()
      activeMode++
    }
    const ui={style,smooth,layout:'Fit'}
    await measure(label,async i=>{
      pixels.set(frames[i%frames.length])
      const result=screen.draw(ui,++sequence,false)
      if (result.method!==expected) throw Error(`Expected ${expected}, got ${result.method}`)
      await view.renderOnce()
    })
  }
} finally {
  screen.dispose()
  await view.dispose()
}
