import {openMeasuredTerminal} from '../terminal.mjs'
import {openRunner} from '../host/controller.mjs'
import {keypadRom} from './keypad.mjs'

if (!process.env.TAMES_HOME || process.argv[2] !== process.env.TAMES_HOME) throw Error('Use the isolated PTY test.')
const runner = await openRunner({root: process.argv[2], rom: keypadRom(), resumePaused: true,
  scripted: true, audioSink: 'offline'})
await runner.request('event', {type: 'presented'})
let at = 0
const owner = await openMeasuredTerminal({
  runner,
  onInput(event) {
    if (event.type !== 'key') return
    if (event.key.name === 'r') owner.pane.refresh('reconnect')
    else if (event.key.name === 'g') owner.pane.refresh('retry')
    else if (event.key.name === 'd') owner.close()
    else throw Error('Unexpected input')
  },
  pane: {
    invalidate(epoch, reason, {width, height}) {
      runner.request('event', {type: 'resize', columns: width, rows: height})
    },
    async report(reading) {
      const {status} = await runner.request('advance', {}, at += 100)
      await owner.view.request('text', 'Paused ' + reading.epoch)
      process.stderr.write(JSON.stringify({...reading, frame: status.frameNumber}) + '\n')
    }
  }
})
if (!(await owner.closed).clean) process.exitCode = 1
