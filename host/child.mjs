import {lockGame} from '../storage/lock.mjs'
import {checksum} from '../storage/schema.mjs'
import {inputTimeline} from '../playback.mjs'
import {gameRunner} from './runner.mjs'
import {lifecycle} from './lifecycle.mjs'
import {gameAudio, stereoOutput} from './audio.mjs'

const [session, branch] = process.argv.slice(2)
if (!process.send || !session || !branch) throw Error('Private game channel required.')

let player, lock, runner, life, timer, frame, fixture, audio
let sequence = 0, last = 0, clock = 0, scripted = false, ended = false
const origin = Number(process.hrtime.bigint()) / 1e6
const now = () => scripted ? clock : Number(process.hrtime.bigint()) / 1e6 - origin

function release() {
  clearTimeout(timer)
  try {
    try { audio?.close() } finally { player?.close() }
  }
  finally {
    player = undefined
    lock?.close()
    lock = undefined
  }
}
function stop(code = 0) {
  if (ended) return
  ended = true
  process.exitCode = code
  setTimeout(() => process.exit(1), 1500).unref()
  try { release() }
  finally { if (process.connected) process.disconnect() }
}
process.once('disconnect', () => stop())
process.once('SIGTERM', () => stop())

async function tick() {
  if (ended || !player) return
  try {
    if (!runner.status().paused) await runner.advance()
    if (!ended && player) timer = setTimeout(tick, runner.status().paused ? 16 : 2)
  } catch { stop(1) }
}

async function open(data) {
  if (sequence !== 1 || !['play', 'recovery'].includes(data.purpose) ||
      !Number.isFinite(data.origin) || !Buffer.isBuffer(data.rom)) throw Error('Invalid open.')
  scripted = data.scripted === true
  let adapter
  if (data.system === 'simulated' && scripted) {
    fixture = (await import('../fixtures/console.mjs')).testConsole()
    adapter = fixture.adapter
  } else if (!data.system || data.system === 'gba') {
    adapter = (await import('../mgba.mjs')).mgba
  } else throw Error('Unknown system.')
  if (ended) return
  const game = {system: adapter.profile.id, digest: checksum(data.rom)}
  lock = lockGame(game, data.root)
  player = adapter.open(data.rom)
  const input = inputTimeline(adapter.profile, {controllerOrigin: data.origin,
    runnerOrigin: scripted ? 0 : origin, speedMode: data.speedMode})
  const output = stereoOutput(data.audioSink ?? (scripted ? 'silent' : 'device'))
  try {
    audio = gameAudio(player, {output, preferences: data.preferences, now})
  } catch (error) { output?.close(); throw error }
  runner = gameRunner(player, {input, now, paused: true, canStep: audio.canStep,
    onSpeed: audio.speed, onSleep: audio.reset, onFrame(value) {
      frame = value
      audio.write(value.samples)
    }})
  life = lifecycle(runner, {resumePaused: data.resumePaused || data.purpose === 'recovery',
    resetAudio: audio.pause, control: audio.control})
  if (!scripted) timer = setTimeout(tick, 0)
  return {game, info: player.describe()}
}

function reply(command, type, fields, done) {
  if (ended || !process.connected) return
  const {action, sequence} = command
  process.send({session, branch, sequence, action, type, status: life?.status(), audio: audio?.status(), ...fields},
    error => error ? stop(1) : done?.())
}

async function dispatch(command) {
  if (ended) return
  const {action, at, data} = command
  if (command.session !== session || command.branch !== branch ||
      command.sequence !== sequence + 1 || !Number.isFinite(at) || at < last) {
    // Never acknowledge a replay under a currently outstanding operation ID.
    return
  }
  ++sequence
  last = at
  if (scripted) clock = at
  try {
    if (action === 'open') {
      const ready = await open(data)
      return reply(command, 'ready', ready)
    }
    if (!player) throw Error('No open game.')
    let result
    switch (action) {
      case 'status': break
      case 'key': result = life.key({...data, at}); break
      case 'event': life.event(data.type, {...data, at}); break
      case 'advance':
        if (!scripted) throw Error('Only scripted playback has an external clock.')
        await runner.advance(clock)
        result = {frame, stats: fixture?.stats}
        break
      case 'memory':
        if (!scripted) throw Error('Only scripted playback exposes raw memory.')
        result = player.readMemory()
        break
      case 'close':
        life.event('detach')
        release()
        return reply(command, 'result', {}, () => stop())
      default: throw Error('Unsupported command.')
    }
    reply(command, 'result', {result})
  } catch (error) {
    const opening = action === 'open' && sequence === 1
    if (opening) release()
    reply(command, 'failure', {code: error.code ?? 'ERUNNER', message: opening ?
      'Could not open this game. Check the file, game lock and native build.' :
      'The game process could not perform this operation.', durable: false,
      actions: opening ? ['cancel'] : ['status', 'close']}, opening ? () => stop(1) : undefined)
  }
}

let ordered = Promise.resolve()
process.on('message', command => {
  ordered = ordered.then(() => dispatch(command)).catch(() => stop(1))
})
