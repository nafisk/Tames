// Pass --play for the independent two-minute runner check. The default
// benchmark below measures preparation only and never opens an audio device.
import {createTestRenderer} from '@opentui/core/testing'
import {display} from '../../src/terminal/display.mjs'
import {field} from '../../src/diagnostics/field.mjs'
import {openDiagnosticGame} from '../../src/runtime/runner-entry.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

const settings = process.argv.includes('--settings')
const candidate = process.argv.includes('--candidate')
if (candidate && (!process.argv.includes('--play') || settings || process.argv.includes('--stall')))
  throw Error('Use --candidate with --play.')
if (settings || process.argv.includes('--stall')) {
  const {execFileSync}=await import('node:child_process')
  const {fileURLToPath}=await import('node:url')
  const script = settings ? 'settings-pty.py' : 'stall-pty.py'
  const args = [fileURLToPath(new URL('../../tests/fixtures/' + script, import.meta.url))]
  if (settings) {
    for (const flag of ['--raw', '--self-test']) if (process.argv.includes(flag)) args.push(flag)
  } else if (process.argv.includes('--device')) args.push('--device')
  execFileSync('python3',args,{stdio:'inherit'})
} else if (process.argv.includes('--play')) {
  const {measurePlay}=await import('./timing.mjs')
  await measurePlay({candidate})
} else await preparation()

async function preparation() {
  const warmup=10, samples=60
  console.log('Preparation only · no terminal writes or live audio. Run tests/runtime/metrics.test.mjs for PTY and runner checks.')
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

  const game=await openDiagnosticGame(testRom())
  try {
    const four = () => { for (let i = 0; i < 4; ++i) game.step() }
    four()
    await measure('Step 1 frame',()=>game.step())
    await measure('Step 4 frames',four)
    await measure('Encode checkpoint',()=>game.capture())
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
  const screen=display(renderer,{pixels,width:240,height:160})
  let sequence=0, activeMode=0
  try {
    for (const [label,smooth,mode,expected] of [
      ['Sharp',false,0,'Kitty Sharp'],['Sharp + Scale2x',true,0,'Kitty Sharp Scale2x'],
      ['Fast',false,1,'Kitty Fast'],['Blocks',false,2,'Blocks'],
    ]) {
      while (activeMode<mode) {
        screen.nextMode()
        activeMode++
      }
      const ui={smooth,layout:'Fit'}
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
}
