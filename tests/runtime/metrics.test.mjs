import {presentToMemory} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import {join} from 'node:path'
import {measurements} from '../../src/runtime/metrics.mjs'
import {measureWriter} from '../../src/terminal/view/writer.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom, keypadLog} from '../fixtures/keypad.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {initializeIndex} from '../../src/data/storage/index.mjs'
import {readGeneration} from '../../src/data/storage/generation.mjs'
import {candidateBuild,expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {verifyReportedTiming} from '../../tools/checks/timing.mjs'

test('a core reporting a wrong video mode, audio rate or build fails before timing begins', () => {
  for (const build of [expectedBuild,candidateBuild]) {
    const info = {system:'gba',build,width:240,height:160,aspect:1.5,fps:59.7275,sampleRate:65536,channels:2}
    verifyReportedTiming(info,build)
    for (const fault of [{fps:50},{aspect:4/3},{width:160},{height:144},{sampleRate:48000},{channels:1},
      {build:build===candidateBuild ? expectedBuild : candidateBuild}])
      assert.throws(()=>verifyReportedTiming({...info,...fault},build))
  }
})

test('the native writer agrees with all bytes read from a physical PTY including teardown', t => {
  const f = storageFixture(t)
  const fixture = name => join(import.meta.dirname, '../fixtures', name)
  const result = spawnSync('python3', [fixture('shutdown-pty.py'), process.execPath,
    fixture('supervised.mjs'), f.dir, 'measure'], {env: f.env, cwd: f.root, encoding: 'utf8', timeout: 25000})
  assert.equal(result.status, 0, result.stderr)
  const {video, observed} = JSON.parse(result.stdout)
  assert.ok(observed > 100)
  assert.deepEqual(video, {bytes: observed, submitted: 3, skipped: 0, peakPending: 1})
})

test('preparation, failed tickets and unrelated sessions contribute no bytes', () => {
  const lib = {
    sessionPostStdout() { return {written: 0, inFlight: true} },
    sessionDrainStdout() { return 11 },
    sessionCompleteOutput() {}
  }
  const before = {...lib}, target = {}, metrics = measurements()
  const restore = measureWriter({renderLib: lib, session: target}, metrics)
  metrics.skip(12)
  metrics.pictureBacklog(1)
  lib.sessionPostStdout(null, target)
  lib.sessionDrainStdout(null, {})
  lib.sessionCompleteOutput(null, target, {byteCount: 150}, false)
  assert.equal(metrics.report().video.bytes, 0)
  lib.sessionDrainStdout(null, target)
  lib.sessionCompleteOutput(null, target, {byteCount: 150}, true)
  restore()
  assert.deepEqual(lib, before)
  assert.deepEqual(metrics.report().video, {bytes: 161, submitted: 0, skipped: 12, peakPending: 1})
})

test('hardware samples, offline PCM and disk independently confirm a measured run', async t => {
  const f = storageFixture(t)
  const r = await openRunner({rom: keypadRom(), root: f.dir, measure: true,
    scripted: true, audioSink: 'offline'})
  t.after(() => r.disconnect())
  await presentToMemory(r)
  const advance = ms => r.request('advance', {}, ms)
  const first = await advance(17)
  await r.request('key', {action: 'a', down: true}, 18)
  await r.request('key', {action: 'a', down: false}, 23)
  const frames = [first]
  for (const ms of [34, 51, 68]) frames.push(await advance(ms))
  const pairs = frames.reduce((n, step) => n + step.result.frame.samples.length / 2, 0)
  const {result} = await r.request('metrics')
  assert.equal(result.game.stereoPairs, pairs)
  assert.ok(Number.isFinite(result.game.maxPCMGapMs) && result.game.maxPCMGapMs > 0)
  assert.equal(result.audio.largestPull, 0)
  assert.equal(result.audio.shortageRequest, 0)
  assert.equal(result.audio.shortageAvailable, 0)
  assert.equal(result.audio.depth, pairs)
  assert.equal(result.audio.drops, 0)
  assert.equal(result.audio.played, 0)
  assert.equal(result.game.steps, Math.floor(68 * r.ready.info.fps / 1000))
  assert.deepEqual(keypadLog((await r.request('memory')).result).samples, [0, 1, 0, 0])
  assert.equal(result.input.sample.count, 2)
  assert.ok(Math.abs(result.input.sample.maxMs - (3000 / r.ready.info.fps - 23)) < 1e-6)
  assert.equal(result.input.elapsed.maxMs, 28)
  await r.request('key', {action: 'fastForward', down: true}, 70)
  await r.request('key', {action: 'fastForward', down: false}, 75)
  await advance(82)
  const start = performance.now()
  assert.equal((await r.close()).code, 0)
  const elapsed = performance.now() - start
  const {saves, game} = r.measurements
  assert.equal(game.fastMs, 5)
  assert.equal(game.activeMs, 82)
  assert.equal(game.steps, Math.floor((82 + 15) * r.ready.info.fps / 1000))
  assert.equal(saves.committed.count, 1)
  assert.ok(saves.committed.meanMs > 0 && saves.committed.meanMs <= elapsed)
  const lock = lockGame(r.ready.game, f.dir)
  t.after(() => lock.close())
  const history = initializeIndex(lock).histories[0]
  assert.equal(readGeneration(lock, history.current).manifest.frameNumber, 1 + game.steps)
})

test('long traces keep a bounded report and count actual save outcomes', () => {
  const metrics = measurements()
  for (let n = 0; n < 100000; n++) {
    metrics.applied({at: n, sampledAt: n + 5, late: n % 10 === 0}, n + 12)
    metrics.saveBacklog(n % 2)
    metrics.save(12, ['committed', 'superseded', 'failed', 'drained'][n % 4])
  }
  const report = metrics.report()
  assert.equal(report.input.late, 10000)
  assert.equal(report.input.elapsed.p95UpperMs, 12)
  assert.equal(report.input.sample.maxMs, 5)
  assert.equal(report.saves.committed.count, 25000)
  assert.equal(report.saves.failed, 25000)
  assert.equal(report.saves.replaced, 25000)
  assert.equal(report.saves.peakPending, 1)
  assert.ok(JSON.stringify(report).length < 1024)
})
