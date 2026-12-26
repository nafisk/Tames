import {presentToMemory} from './presentation.mjs'
// Private PTY harness. Never run against the normal save location.
import {openRunner} from '../../src/app/controller.mjs'
import {openTerminal} from '../../src/terminal/session.mjs'
import {terminalProbes} from '../../src/terminal/probes.mjs'
import {keypadRom} from './keypad.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'

const root = process.argv[2]
if (!root || root !== process.env.TAMES_HOME || !process.stdin.isTTY) throw Error('Fixture root and TTY required.')
function report(data) { process.stderr.write(JSON.stringify(data) + '\n') }
const runner = await openRunner({root, rom: keypadRom(), scripted: true, audioSink: 'offline'})
const probes = terminalProbes()
const owner = await openTerminal({runner, probes, output: {measure: process.argv[3] === 'measure'}, onBytes(bytes) {
  if (bytes.includes(100)) owner.close().then(async state => {
    if (state.closed) return
    const {saves} = await runner.request('status')
    let locked = false
    try { lockGame(runner.ready.game, root).close() }
    catch (error) { locked = error.code === 'EBUSY' }
    report({...state, raw: !!process.stdin.isRaw, uncertain:saves.uncertain, locked})
  })
  if (bytes.includes(114) && process.argv[3] === 'retry')
    runner.request('recover',{action:'retry'}).then(() => owner.close())
}})
const {view} = owner
await view.request('control', probes.begin(0))
await view.request('text', 'Test')
if (process.argv[3] === 'measure') {
  await Promise.all([view.request('text', 'First'), view.request('text', 'Second')])
}
await presentToMemory(runner)
const sample = await runner.request('advance', {}, 75)
if (process.argv[3] === 'retry') writeFileSync(join(root, 'test-save-fault'),'sync',{flag:'wx'})
if (['interrupt', 'double-term'].includes(process.argv[3]))
  writeFileSync(join(root, 'interrupt-final-checkpoint'), process.argv[3], {flag: 'wx'})
report({view: view.pid, runner: runner.pid, frame: sample.status.frameNumber, raw: process.stdin.isRaw})
const result = await owner.closed
lockGame(runner.ready.game, root).close()
// macOS revokes the slave when its controlling process exits. Let the
// parent inspect termios before relinquishing the foreground session.
await new Promise(resolve => {
  const guard = setTimeout(resolve, 3000)
  process.once('SIGUSR2', () => { clearTimeout(guard); resolve() })
  report({...result, raw: !!process.stdin.isRaw, video: view.measurements})
})
