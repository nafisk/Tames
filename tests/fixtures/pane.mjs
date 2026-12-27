import {inspectAudio} from '../../src/app/probe.mjs'
import {presentFirst} from '../../src/app/startup.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {openMeasuredTerminal, openCandidateTerminal} from '../../src/terminal/session.mjs'
import {openRunner} from '../../src/app/controller.mjs'
import {keypadRom} from './keypad.mjs'

if (!process.env.TAMES_HOME || process.argv[2] !== process.env.TAMES_HOME) throw Error('Use the isolated PTY test.')
const runner = await openRunner({root: process.argv[2], rom: keypadRom(), resumePaused: true,
  scripted: true, audioSink: 'offline'})
let at = 0
const pixels = Uint32Array.from({length: 240*160}, (_, i) => (i*7919) | 0xff000000)
const frame = {width: 240, height: 160, pixels, aspect: 1.5}
const open = process.argv[3] === '--candidate-focus' ? openCandidateTerminal : openMeasuredTerminal
const owner = await open({
  runner,
  onInput(event) {
    if (event.type !== 'key') return
    if (event.key.name === 'r') owner.pane.refresh('reconnect')
    else if (event.key.name === 'g') owner.pane.refresh('retry')
    else if (event.key.name === 'd') owner.close()
    else throw Error('Unexpected input')
  },
  pane: {
    audio: inspectAudio,
    invalidate(epoch, reason, {width, height}) {
      runner.request('event', {type: 'resize', columns: width, rows: height})
    },
    async report(reading) {
      if (!at) {
        const first = await presentFirst(runner, frameDelivery(owner.view), {pane: reading})
        if (!first.presented || !first.status.paused || first.audio.running) throw Error('Unsafe startup.')
      }
      const {status} = await runner.request('advance', {}, at += 100)
      const output = await owner.view.request('frame', {frame, pane: reading, frameNumber: 0,
        force: true, hideHud: true, layout: 'Fill', smooth: true})
      process.stderr.write(JSON.stringify({...reading, output, frame: status.frameNumber}) + '\n')
    }
  }
})
if (!(await owner.closed).clean) process.exitCode = 1
