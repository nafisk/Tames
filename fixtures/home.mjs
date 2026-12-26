// Run only with pane-pty.py inside its disposable foreground terminal.
import {openMenu} from '../ui/home.mjs'
import {inputFocus} from '../ui/focus.mjs'
import {paintScreen} from '../ui/screen.mjs'
import {openMeasuredTerminal} from '../terminal.mjs'

const root = process.argv[2]
if (!root || root !== process.env.TAMES_HOME || !process.stdin.isTTY) throw Error('Fixture required.')
const focus = inputFocus({owner:'menu',resolve:()=>{}})
let page
async function paint() {
  const result = await paintScreen(owner.view,focus,page.model)
  page.painted(result)
  process.stderr.write(JSON.stringify(result)+'\n')
}
const owner = await openMeasuredTerminal({onInput(event) {
  const intent = page?.handle(focus.route(event,performance.now()))
  if (intent?.kind === 'quit') owner.close()
  else if (intent?.kind === 'paint') void paint()
}})
const pane = await owner.measured
page = await openMenu({kind:'home'},{root,pane})
await paint()
if (!(await owner.closed).clean) process.exitCode = 1
