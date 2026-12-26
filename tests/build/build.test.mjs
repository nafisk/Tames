import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {inflateRawSync} from 'node:zlib'
import {test} from 'node:test'
import {storageFixture} from '../fixtures/storage.mjs'
import {nativeBuild, openGame, restoreCheckpoint} from '../../src/systems/mgba/mgba.mjs'
import {expectedBuild, patchBattery, patchRestore, verifyBuild} from '../../src/systems/mgba/compat.mjs'
import {verifyCache} from '../../scripts/build.mjs'
import {checksum, fingerprintId} from '../../src/data/storage/schema.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'

function checkpoint() {
  const instance = openGame(testRom())
  try {
    assert.deepEqual(instance.build, nativeBuild())
    instance.run(12, 0)
    return instance.checkpoint()
  } finally { instance.close() }
}

test('the active library reports the entire native fingerprint and saves it with the checkpoint', () => {
  const build = nativeBuild()
  assert.deepEqual(build, expectedBuild)
  assert.equal(Object.isFrozen(build), true)
  const saved = checkpoint()
  assert.equal(saved.build, build.revision)
  assert.deepEqual(saved.fingerprint, build)
  const restored = openGame(testRom(), saved)
  try { assert.deepEqual(restored.build, build) }
  finally { restored.close() }
})

test('every incompatible field blocks restore before any native write or deserialization', t => {
  const saved = checkpoint()
  const ram = inflateRawSync(Buffer.from(saved.ram, 'base64'))
  const core = {gba_write_ram: t.mock.fn(() => 1), gba_restore: t.mock.fn(() => 1),
    gba_get_clock: () => 0,
    gba_ram_type: () => 1, gba_ram_size: () => ram.length, gba_read_ram: dst => ram.copy(dst),
    gba_seed_frame: t.mock.fn(() => 1)}
  const screen = Buffer.alloc(240 * 160 * 4)
  const build = nativeBuild()
  for (const [field, value] of Object.entries({
    adapter: 'other', revision: '1'.repeat(40), patch: '2'.repeat(64), abi: build.abi + 1,
    serialization: build.serialization + 1, options: '3'.repeat(64)
  })) {
    const fingerprint = {...build, [field]: value}
    assert.throws(() => verifyBuild(fingerprint), /incompatible/)
    assert.throws(() => restoreCheckpoint(core, {...saved, fingerprint}, build, screen), /different/)
    assert.throws(() => restoreCheckpoint(core, saved, fingerprint, screen), /different/)
  }
  const legacy = {...saved}
  delete legacy.fingerprint
  assert.throws(() => restoreCheckpoint(core, legacy, {...build, patch: '0'.repeat(64)}, screen))
  assert.throws(() => restoreCheckpoint(core, {...legacy, build: 'unknown'}, build, screen))
  assert.throws(() => restoreCheckpoint(core, {...saved, fingerprint: null}, build, screen))
  assert.equal(core.gba_write_ram.mock.callCount(), 0)
  assert.equal(core.gba_restore.mock.callCount(), 0)
  assert.equal(core.gba_seed_frame.mock.callCount(), 0)
  restoreCheckpoint(core, saved, build, screen)
  assert.equal(core.gba_restore.mock.callCount(), 1)
})

test('apply the approved patch exactly once to the pinned source, including a cached build', () => {
  const src = join(homedir(), 'Developer', 'termgba-mgba')
  const code = execFileSync('git', ['-C', src, 'show', expectedBuild.revision +
    ':src/platform/libretro/libretro.c'], {encoding: 'utf8',
    env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}})
  const patched = patchRestore(code)
  assert.equal(checksum(patched), expectedBuild.patch)
  assert.throws(() => patchRestore(patched), /restore source/)
  assert.throws(() => patchRestore(code + '\n'), /patch fingerprint/)
  const battery = execFileSync('git', ['-C', src, 'show', expectedBuild.revision +
    ':src/gba/savedata.c'], {encoding: 'utf8'})
  assert.doesNotMatch(patchBattery(battery), /struct GBASavedataRTCBuffer buffer;/)
  assert.throws(() => patchBattery(battery + '\n'), /patch fingerprint/)
})

test('a stale receipt, changed archive or redirected cache is never a cache hit', t => {
  const {root, dir} = storageFixture(t)
  const key = fingerprintId(expectedBuild)
  const file = join(dir, 'mgba_libretro.a')
  const receipt = join(dir, 'receipt.json')
  assert.equal(verifyCache(dir, key), false)
  fs.writeFileSync(file, 'example')
  fs.writeFileSync(receipt, JSON.stringify({key, hash: checksum('example')}))
  assert.equal(verifyCache(dir, key), true)
  assert.equal(verifyCache(dir, fingerprintId({...expectedBuild, abi: 77})), false)
  fs.writeFileSync(file, 'changed')
  assert.equal(verifyCache(dir, key), false)
  fs.unlinkSync(file)
  const elsewhere = join(root, 'elsewhere')
  fs.writeFileSync(elsewhere, 'example')
  fs.symlinkSync(elsewhere, file)
  assert.equal(verifyCache(dir, key), false)
})

import {abi3Files, inputDigest, stageNativeInputs, verifyInputs, verifyNativeInputs,
  verifyStagedInputs} from '../../scripts/inputs.mjs'

test('the ABI 3 pin follows bytes through a move and covers the compiler staging directory', t => {
  const {dir, root} = storageFixture(t)
  const relocated = {}
  for (const [id, file] of Object.entries(abi3Files).reverse()) {
    const name = 'moved ' + Object.keys(relocated).length
    fs.copyFileSync(file, join(root, name))
    relocated[id] = name
  }
  const original = verifyNativeInputs()
  assert.deepEqual(verifyNativeInputs(root, relocated), original)
  assert.match(original['bridge.c'].toString(), /#include "native\/frame\.h"/)
  assert.equal(fingerprintId(expectedBuild), '8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d')
  stageNativeInputs(dir)
  verifyStagedInputs(dir)
  for (const [id, bytes] of Object.entries(original)) {
    const staged = join(dir, id)
    assert.deepEqual(fs.readFileSync(staged), Buffer.from(bytes))
    const altered = Buffer.from(bytes)
    altered[0] ^= 1
    fs.writeFileSync(staged, altered)
    assert.throws(() => verifyStagedInputs(dir), /fingerprint/)
    fs.writeFileSync(staged, bytes)
    if (!relocated[id]) continue
    const file = join(root, relocated[id])
    fs.writeFileSync(file, altered)
    assert.throws(() => verifyNativeInputs(root, relocated), /fingerprint/)
    fs.writeFileSync(file, bytes)
  }
  verifyStagedInputs(dir)
})

test('input order is immaterial and length prefixes protect both names and bytes', () => {
  assert.equal(inputDigest({b:'1', a:'2'}), inputDigest({a:'2', b:'1'}))
  assert.notEqual(inputDigest({a:'bc'}), inputDigest({ab:'c'}))
  assert.notEqual(inputDigest({a:'b', c:'d'}), inputDigest({a:'bcd'}))
})

test('source and installed OpenTUI inputs agree, including the native platform package',t=>{
  verifyInputs(process.cwd())
  const {root}=storageFixture(t)
  for (const name of ['package.json','package-lock.json','.node-version',
    'node_modules/@opentui/core/package.json','node_modules/@opentui/core-darwin-arm64/package.json']) {
    fs.mkdirSync(join(root,name,'..'),{recursive:true})
    fs.copyFileSync(name,join(root,name))
  }
  verifyInputs(root)
  const binary=join(root,'node_modules/@opentui/core-darwin-arm64/package.json')
  fs.writeFileSync(binary,JSON.stringify({name:'@opentui/core-darwin-arm64',version:'0.0.0'}))
  assert.throws(()=>verifyInputs(root),/npm ci/)
  fs.writeFileSync(join(root,'.node-version'),'0.0.0')
  assert.throws(()=>verifyInputs(root),/pinned Node/)
})
