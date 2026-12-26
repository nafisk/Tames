// Run only with pane-pty.py inside its disposable foreground terminal.
import {openMenu} from '../../src/ui/screens/home.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'
import {openMeasuredTerminal} from '../../src/terminal/session.mjs'
import {library} from '../../src/ui/screens/library.mjs'

const root = process.argv[2]
if (!root || root !== process.env.TAMES_HOME || !process.stdin.isTTY) throw Error('Fixture required.')
const focus = inputFocus({owner:'menu',resolve:()=>{}})
let page
async function paint() {
  const result = await paintScreen(owner.view,focus,page.model)
  page.painted(result)
  process.stderr.write(JSON.stringify(result)+'\n')
}
const owner = await openMeasuredTerminal({async onInput(event) {
  if (event.key?.name==='q') return owner.close()
  const intent = await page?.handle(focus.route(event,performance.now()))
  if (intent?.kind === 'quit') owner.close()
  else if (intent?.kind === 'paint') { await page.ready; await paint() }
}})
const pane = await owner.measured
if (process.argv[3]==='library') {
  const {libraryEntry}=await import('../../src/data/library/catalog.mjs')
  const entries=[0,1,2].map(i=>libraryEntry({system:'gba',digest:String(i).repeat(64)},'/game'+i+'.gba',1))
  page=await library({root,pane,available:true,catalog:{entries,views:{}},read:({row})=>{
    const i=Number(row.game.digest[0])
    return i===0?{action:'Play'}:{action:'Resume',frame:{id:String(i),width:240,height:160,
      pixels:new Uint32Array(240*160).fill(i===1?0xffcc0044:0xff22bb66),activeMs:500,capturedAt:0}}
  }})
  await page.ready
} else page = await openMenu({kind:'home'},{root,pane})
await paint()
if (!(await owner.closed).clean) process.exitCode = 1
