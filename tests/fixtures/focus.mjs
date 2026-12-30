import {join} from 'node:path'
import {runApplication} from '../../src/app/application.mjs'
import {openCandidateTerminal} from '../../src/terminal/session.mjs'

// Feed the real controller boundary without loading XInput or opening a device.
export function windowsPadFixture() {
  const calls = []
  const state = {proof:31, buttons:0, calls, closed:0}
  const api = {
    tames_gamepad_sample(generation, bytes) {
      calls.push(generation)
      if (state.failed) throw Error('Helper lost')
      bytes.writeUInt32LE(state.generation ?? generation)
      bytes.writeUInt16LE(state.buttons,4)
      bytes[7] = state.trigger ?? 0
      bytes.writeInt16LE(state.x ?? 0,8)
      bytes.writeInt16LE(state.y ?? 0,10)
      return state.proof
    },
    tames_gamepad_close() { ++state.closed }
  }
  const tty = {isTTY:true}
  state.pad = {platform:'win32', input:tty, output:tty, verifiedGamepad:() => api}
  return state
}

if (import.meta.main) {
  const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
  const [, , path, mode] = process.argv
  if (!HOME || TAMES_HOME !== join(HOME, 'data') || TERMGBA_HOME !== TAMES_HOME ||
      path !== join(HOME, 'Marker.gba') || !['auto', 'blocks'].includes(mode) || process.argv.length !== 4)
    throw Error('Use the isolated focus matrix.')

  const request = {kind:'open', path, flags:mode === 'blocks' ? {video:'blocks'} : {}}
  const result = await runApplication(request, {openSession:openCandidateTerminal, audioSink:'offline'})
  if (!result.clean || !result.saved || result.failed || result.reason !== 'detach') process.exitCode = 1
}
