import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {once} from 'node:events'
import fs from 'node:fs'
import {syncBuiltinESMExports} from 'node:module'
import {basename, join} from 'node:path'
import {savedMoment, game} from './records.mjs'
import {storageFixture} from './storage.mjs'
import {fingerprintId} from '../../src/contracts/records.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {ownedIndexesV2} from '../../src/data/storage/index.mjs'
import {positionReader, readGeneration} from '../../src/data/storage/read.mjs'
import {inspectRecoveryV2, readResumeV2} from '../../src/data/storage/recovery.mjs'
import {emptyIndexV2} from '../../src/data/storage/schema.mjs'
import {readSlotsV2} from '../../src/data/storage/slots.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'

const positions = positionReader(expectedBuild)
const fingerprint = fingerprintId(expectedBuild)

// v11 flash image with embedded RAM, a civil RTC and a distinct cartridge clock per save.
function moment(seed) {
  const snapshot = savedMoment(expectedBuild, seed, {clock:true})
  const {clock} = snapshot.payloads
  clock.writeBigInt64LE(BigInt(seed), 4)
  clock.writeBigInt64LE(BigInt(1700000000 + seed), 12)
  return {...snapshot, game}
}

// Only the disposable child installs hooks. Die inside the call boundary,
// before cleanup, error handling or a successful reply can run.
if (import.meta.main) {
  const {HOME, TAMES_HOME, TERMGBA_HOME} = process.env
  assert.equal(fs.realpathSync(HOME), process.cwd())
  assert.equal(TAMES_HOME, join(HOME, 'data'))
  assert.equal(TERMGBA_HOME, TAMES_HOME)
  assert.ok(fs.lstatSync(TAMES_HOME).isDirectory())
  const [seed, cut] = process.argv.slice(2).map(Number)
  assert.ok([1, 2, 3].includes(seed) && Number.isSafeInteger(cut) && cut >= 0)
  const trace = []
  function edge(event) {
    trace.push(event)
    if (trace.length === cut) {
      fs.writeSync(1, JSON.stringify(trace))
      process.kill(process.pid, 'SIGKILL')
    }
  }
  function around(name, call) {
    edge('before ' + name)
    const result = call()
    edge('after ' + name)
    return result
  }
  const {fsyncSync, renameSync} = fs
  fs.fsyncSync = fd => around(fs.fstatSync(fd).isDirectory() ? 'sync dir' : 'sync file', () => fsyncSync(fd))
  fs.renameSync = (from, to) => around('rename ' + basename(to), () => renameSync(from, to))
  const ffi = process.getBuiltinModule('node:ffi'), open = ffi.dlopen
  ffi.dlopen = (file, symbols) => {
    const lib = open.call(ffi, file, symbols)
    if (!symbols.renamex_np) return lib
    return {functions: {renamex_np(from, to, flags) {
      const name = basename(to.toString('utf8', 0, to.length - 1))
      const target = /^[a-f0-9]{32}$/.test(name) ? 'generation' : name
      return around('exclusive ' + target, () => lib.functions.renamex_np(from, to, flags))
    }}}
  }
  syncBuiltinESMExports()
  const {saveWriterV2} = await import('../../src/data/storage/writer.mjs')
  const lock = lockGame(game, TAMES_HOME)
  const writer = saveWriterV2(lock, {positions, compress: true})
  const receipt = await writer.submit({...writer.status(), kind: 'autosave', sequence: seed, snapshot: moment(seed)})
  assert.equal(receipt.outcome, 'committed')
  assert.equal(receipt.revision, seed)
  lock.close()
  fs.writeSync(1, JSON.stringify(trace))
}

async function run(t, base, seed, cut = 0) {
  const {root, dir, env} = storageFixture(t)
  if (base) fs.cpSync(join(base.dir, 'games'), join(dir, 'games'), {recursive: true})
  const child = spawn(process.execPath, ['--experimental-ffi', import.meta.filename, String(seed), String(cut)],
    {cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], timeout: 15000})
  let stdout = '', stderr = ''
  child.stdout.on('data', bytes => { stdout += bytes })
  child.stderr.on('data', bytes => { stderr += bytes })
  assert.deepEqual(await once(child, 'close'), cut ? [null, 'SIGKILL'] : [0, null], stderr)
  return {dir, trace: JSON.parse(stdout)}
}

function reopen(dir, base, published) {
  const lock = lockGame(game, dir)
  try {
    const shown = inspectRecoveryV2(lock, positions)
    const revision = (base?.current.revision ?? 0) + Number(published)
    if (!revision) {
      const folder = join(lock.dir, 'generations')
      const evidence = fs.existsSync(folder) && fs.readdirSync(folder).length
      assert.equal(shown.reason, evidence ? 'damaged-checkpoint' : 'new')
      assert.notEqual(shown.durability, 'verified')
      assert.ok(!shown.checkpoint && !shown.earlier && !shown.actions.includes('resume'))
      if (evidence) assert.ok(!shown.actions.includes('start'))
      return
    }
    assert.equal(shown.reason, 'ready')
    assert.equal(shown.revision, revision)
    const {current, previous} = ownedIndexesV2(lock)
    const {ref, manifest, payloads} = readResumeV2(lock, positions, shown)
    const expected = moment(revision)
    assert.deepEqual(payloads, expected.payloads)
    for (const key of ['frameNumber', 'activeMs', 'capturedAt']) {
      assert.equal(manifest[key], expected[key])
      assert.equal(shown.checkpoint[key], expected[key])
    }
    const list = readSlotsV2(lock, positions)
    assert.equal(list.revision, revision)
    assert.equal(list.automatic.tag, shown.checkpoint.tag)
    assert.deepEqual(list.automatic.ref, ref)
    assert.deepEqual(list.automatic.frame, expected.payloads.frame)
    if (published) {
      const prior = base?.current ?? emptyIndexV2(game)
      const fallback = prior.automatic.ref ?? null
      assert.deepEqual(current, {...prior, ...(base && {fallback: prior.automatic}), revision, automatic: {fingerprint, ref},
        histories: [{fingerprint, current: ref, previous: fallback}]})
      if (base || previous) assert.deepEqual(previous, prior)
      if (base) {
        assert.throws(() => readResumeV2(lock, positions, base.shown), {code: 'ESTALE'})
        const mixed = {...shown, checkpoint: {...shown.checkpoint, ref: base.shown.checkpoint.ref}}
        assert.throws(() => readResumeV2(lock, positions, mixed), {code: 'ESTALE'})
      }
    } else {
      assert.deepEqual(current, base.current)
      // Between index renames the two copies can be identical.
      assert.deepEqual(previous, previous?.revision === revision ? current : base.previous)
      assert.deepEqual(shown, base.shown)
    }
    const fallback = current.histories[0].previous
    assert.equal(manifest.parent, fallback?.id ?? null)
    if (fallback) assert.deepEqual(readGeneration(lock, fallback).payloads, moment(revision - 1).payloads)
    return {dir, current, previous, shown}
  } finally { lock.close() }
}

export async function checkV2Crashes(t) {
  let base, cuts = 0
  // Bootstrap, create the fallback, then replace an existing fallback.
  for (const seed of [1, 2, 3]) {
    const {dir, trace} = await run(t, base, seed)
    const next = reopen(dir, base, true)
    // An exclusive bootstrap can install an empty index before the real save.
    const publish = trace.lastIndexOf('after rename game.json')
    assert.ok(publish > 0 && trace.slice(publish).includes('after sync dir'))
    assert.ok(trace.includes('after exclusive generation'))
    assert.ok(trace.filter(event => event === 'after sync file').length >= 6)
    for (const [i, edge] of trace.entries()) {
      try {
        const crash = await run(t, base, seed, i + 1)
        assert.deepEqual(crash.trace, trace.slice(0, i + 1))
        reopen(crash.dir, base, i >= publish)
        ++cuts
      } catch (cause) {
        throw Error('Save ' + seed + ', cut ' + (i + 1) + ' ' + edge, {cause})
      }
    }
    base = next
  }
  t.diagnostic('Interrupted and reopened ' + cuts + ' save boundaries')
}
