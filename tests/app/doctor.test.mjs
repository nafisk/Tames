import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {chmodSync, symlinkSync} from 'node:fs'
import {doctor} from '../../src/app/doctor.mjs'
import {capture, inspectBuild} from '../../src/app/probe.mjs'
import {expectedAudioBuild} from '../../src/systems/audio-compat.mjs'
import {candidateBuild as expectedBuild, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const ok = output => ({status: 'ok', output})
const healthy = system => ok(JSON.stringify(system === 'gba' ? expectedBuild : gbBuild))
const fake = (core, audio = 'available') => ({run: async (cmd, args) =>
  args.at(-1)?.endsWith('/systems/audio.mjs') ? ok(JSON.stringify(expectedAudioBuild)) :
  args.length ? typeof core === 'function' ? core(args.at(-1)) : ok(core) : ok(audio)})

test('the real build is measured in isolation without a game, storage writes or sound', async t => {
  const f = storageFixture(t)
  const result = await doctor({env: f.env})
  assert.deepEqual(Object.keys(result.builds), expectedSystems)
  for (const system of expectedSystems) assert.equal(result.builds[system].status, 'ready')
  assert.equal(result.build.revision, expectedBuild.revision.slice(0, 12))
  assert.equal(result.build.abi, expectedBuild.abi)
  assert.equal(result.storage.status, 'accessible')
  for (const name of ['focus', 'graphics', 'pixels', 'releases']) {
    assert.equal(result[name].status, 'untested')
    assert.ok(result[name].fix)
  }
  assert.ok(['available', 'no-output', 'failed', 'timeout'].includes(result.audio.status))
  const absent = await doctor({env: f.env, probes: fake(() => ({status:'missing'}))})
  assert.equal(absent.build.status, 'missing')
  for (const system of expectedSystems) assert.equal(absent.builds[system].status, 'missing')
  assert.ok(absent.build.fix)
  assert.notEqual(absent.audio.status, 'missing')
  assert.deepEqual(f.snapshot(), [])
})

test('crash, hang, excessive output or a forged identity only fail the affected probe', async t => {
  const f = storageFixture(t)
  for (const [script, expected] of [
    ['process.kill(process.pid, "SIGKILL")', 'failed'],
    ['setInterval(() => {}, 1000)', 'timeout'],
    ['process.stdout.write("a".repeat(4096))', 'failed'],
    ['process.stdout.write("private device details")', 'incompatible']
  ]) {
    const probes = fake(system => system === 'gba'
      ? capture(process.execPath, ['-e', script], expected === 'timeout' ? 120 : 3000)
      : healthy(system))
    const report = await doctor({env: f.env, probes})
    assert.equal(report.build.status, expected)
    for (const other of expectedSystems.slice(1)) assert.equal(report.builds[other].status,'ready')
    assert.ok(report.build.fix)
    assert.equal(report.audio.status, 'available')
    assert.doesNotMatch(JSON.stringify(report), /private device/)
  }
  const probes = fake(JSON.stringify({...expectedBuild, abi: 1000}))
  assert.equal((await doctor({env: f.env, probes})).build.status, 'incompatible')
  assert.deepEqual(f.snapshot(), [])
})

test('device availability, missing helper and setup observations are independent', async t => {
  const f = storageFixture(t)
  const terminal = {graphics: 'kitty', pixels: {width: 1280, height: 900, raw: 'hidden'},
    focus: 'supported', releases: 'unsupported'}
  const report = await doctor({env: f.env, probes: fake(healthy, 'no-output'), terminal})
  assert.equal(report.audio.status, 'no-output')
  assert.ok(report.audio.fix)
  assert.equal(report.build.status, 'ready')
  for (const system of expectedSystems) assert.equal(report.builds[system].status, 'ready')
  assert.equal(report.graphics.status, 'kitty')
  assert.equal(report.focus.status, 'supported')
  assert.equal(report.releases.status, 'unsupported')
  assert.ok(report.releases.fix)
  assert.deepEqual(report.pixels, {status: 'measured', width: 1280, height: 900})
  const missing = await doctor({env: f.env, probes: {audio: join(f.root, 'unavailable')}})
  assert.equal(missing.audio.status, 'missing')
  assert.equal(missing.build.status, 'ready')
  for (const system of expectedSystems) assert.equal(missing.builds[system].status, 'ready')
  assert.deepEqual(f.snapshot(), [])
})

test('save location is a label, and unsafe or unused storage stays untouched', async t => {
  const f = storageFixture(t)
  const check = async path => (await doctor({env: {TERMGBA_HOME: path}, probes: fake(healthy)})).storage
  assert.deepEqual(await check(join(f.dir, 'sub', 'folder')), {location: 'TERMGBA_HOME', status: 'new'})
  const link = join(f.root, 'link')
  symlinkSync(f.dir, link)
  assert.equal((await check(link)).status, 'unavailable')
  chmodSync(f.dir, 0o777)
  const unsafe = await check(f.dir)
  assert.ok(unsafe.fix)
  assert.equal(unsafe.status, 'unavailable')
  assert.deepEqual(f.snapshot(), [])
})

test('a build probe only sends a built-in system ID to the subprocess', async () => {
  for (const request of [{bridge:'../bad.dylib'}, {audio:'other'}, {system:'../bridge.dylib'}, {system:'simulated'},
    {system:'nes'}, ...['gbc', 'gb'].filter(id => !expectedSystems.includes(id)).map(system => ({system})),
    {system:'gba',module:'other.mjs'}]) {
    const result = await inspectBuild({...request,run:()=>assert.fail('Unexpected process')})
    assert.equal(result.status,'incompatible')
  }
  for (const system of expectedSystems) {
    const status = await inspectBuild({...(system === 'gba' ? {} : {system}), run:async (command,args) => {
      assert.equal(command,process.execPath)
      assert.equal(args.at(-1),system)
      const {status,output} = await capture(command,[...args.slice(0,-1),'../bridge.dylib'])
      assert.equal(status,'failed')
      assert.equal(output,undefined)
      return healthy(system)
    }})
    assert.equal(status.status,'ready')
  }
})
