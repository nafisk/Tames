// Run the actual historical writer, including its native restore patch. Never
// synthesize old checkpoints by editing the output of the current version.
import {execFileSync} from 'node:child_process'
import {existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {flatRevision as revision} from '../../scripts/history.mjs'

const root = join(import.meta.dirname, '../..')
const cache = join(root, '.native', 'v1-' + revision)
const files = ['player.mjs', 'mgba.mjs', 'test-rom.mjs', 'playback.mjs', 'session.mjs',
  'build-core.sh', 'bridge.c', 'sound.c', 'sound.h']

function prepareWriter() {
  const ready = () => existsSync(join(cache, '.native', 'bridge.dylib'))
  if (ready()) return
  mkdirSync(join(root, '.native'), {recursive: true, mode: 0o700})
  const stage = mkdtempSync(join(root, '.native', 'build-v1-'))
  const env = {...process.env, GIT_ALLOW_PROTOCOL: 'file', GIT_NO_LAZY_FETCH: '1',
    GIT_NO_REPLACE_OBJECTS: '1'}
  try {
    const archive = execFileSync('git', ['archive', revision, '--', ...files], {cwd: root, env})
    execFileSync('tar', ['-xf', '-'], {cwd: stage, input: archive})
    execFileSync('sh', ['build-core.sh'], {cwd: stage, env, stdio: 'pipe'})
    // Readers see a complete build even if two test processes race.
    try { renameSync(stage, cache) }
    catch (error) { if (!ready()) throw error }
  } finally {
    rmSync(stage, {recursive: true, force: true})
  }
}

export function frameClock(key = 'x') {
  let time = 0
  return {
    now: () => time,
    step(player, pressed) {
      player.clock.key({source: 'kitty', name: key}, pressed)
      time += 1000 / player.game.fps + 0.000001
      player.clock.tick()
    }
  }
}

export function sample(player) {
  return {frames: player.clock.frames, pixels: player.game.pixels.slice(), ram: player.game.ram()}
}

// The stripe color is the original ROM's observable reading of the A button.
export const inputs = [false, true, true, false, true, false]

export async function createV1(t, style, rom) {
  if (![0, 1, 2, 3].includes(style)) throw new RangeError('Unknown v1 style')
  prepareWriter()
  const load = name => import(pathToFileURL(join(cache, name)).href)
  const {attach} = await load('player.mjs')
  const {testRom} = await load('test-rom.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'tames-v1-'))
  t.after(() => rmSync(dir, {recursive: true, force: true}))
  const path = join(dir, 'Original fixture.gba')
  writeFileSync(path, rom ?? testRom(), {flag: 'wx', mode: 0o600})
  const clock = frameClock()
  const session = attach(path, {dir, now: clock.now})
  try {
    const prefs = {style, scene: 0, layout: 'Integer', smooth: true,
      hideHud: true, muted: true, volume: 70}
    Object.assign(session.ui, prefs)
    for (let i = 0; i < 24; i++) clock.step(session, i === 23)
    session.save()
    const saved = sample(session)
    const trace = inputs.map(pressed => {
      clock.step(session, pressed)
      return sample(session)
    })
    return {dir, path, id: session.id, prefs, saved, trace, reopen: copy => {
      const restored = attach(path, {dir: copy, now: clock.now})
      try { return sample(restored) }
      finally { restored.close() }
    }}
  } finally {
    session.close()
  }
}
