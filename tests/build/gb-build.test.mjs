import assert from 'node:assert/strict'
import {execFileSync, spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir} from 'node:os'
import {basename, join} from 'node:path'
import {test} from 'node:test'
import {storageFixture} from '../fixtures/storage.mjs'
import {verifyGbCache} from '../../scripts/build.mjs'
import {gbFiles, stageGbInputs, verifyGbInputs, verifyStagedGbInputs} from '../../scripts/inputs.mjs'
import {inspectGbStage} from '../../src/app/probe.mjs'
import {checksum, fingerprintId} from '../../src/contracts/records.mjs'
import {candidateBuild, expectedBuild, gbArchiveHash, gbBridgeHash, gbBuild,
  gbSettings, patchGbCore, verifyGbBuild} from '../../src/systems/mgba/compat.mjs'
import {v2Registry} from '../../src/systems/registry.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'

const source = join(import.meta.dirname, '../..')
const mgba = join(homedir(), 'Developer/termgba-mgba')
const key = fingerprintId(gbBuild)
const cache = '.native/core-' + key
const library = 'gb-bridge.dylib'

test('GB identity covers the original core, private patch and release profile set', () => {
  assert.equal(key, '0c1234063968ea6acc36d00088602a2e52b086e83a7040b9fb4b43421a13df48')
  assert.equal(fingerprintId(candidateBuild), '208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341')
  assert.equal(fingerprintId(expectedBuild), '8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d')
  assert.deepEqual(v2Registry.ids, expectedSystems)
  assert.equal(v2Registry.has('nes'), false)
  assert.equal(v2Registry.acceptsBuild('gba', key), false)
  for (const id of expectedSystems)
    if (id !== 'gba') assert.equal(v2Registry.acceptsBuild(id, key), true)
  assert.equal(gbBuild.revision, candidateBuild.revision)
  assert.equal(gbBuild.abi, 4)
  assert.equal(gbSettings.clock, 'M3C1:model:edge:sub-ms-u16le:civil-ms-u64le:live:latched')
  assert.equal(gbBuild.serialization, 3)
  assert.deepEqual(gbSettings.models, {gb:'DMG', gbc:'CGB'})
  assert.equal(gbSettings.borders, false)
  assert.deepEqual(verifyGbBuild(gbBuild), gbBuild)
  for (const field of Object.keys(gbBuild)) {
    const value = typeof gbBuild[field] === 'number' ? gbBuild[field] + 1 :
      field === 'adapter' ? 'mgba' : '0'.repeat(gbBuild[field].length)
    assert.throws(() => verifyGbBuild({...gbBuild, [field]:value}), /incompatible/)
  }
  const original = execFileSync('git', ['-C', mgba, 'show', gbBuild.revision +
    ':src/platform/libretro/libretro.c'], {encoding:'utf8',
    env:{...process.env, GIT_NO_REPLACE_OBJECTS:'1', GIT_NO_LAZY_FETCH:'1'}})
  const patched = patchGbCore(original)
  assert.equal(checksum(patched), gbBuild.patch)
  assert.throws(() => patchGbCore(patched), /fingerprint/)
  assert.throws(() => patchGbCore(original.replace('luxLevel = 0;', 'luxLevel = 1;')), /fingerprint/)
  assert.throws(() => patchGbCore(original + '\n'), /fingerprint/)
})

test('GB inputs keep their identity when moved and reject a changed byte before linking', t => {
  const {root, dir} = storageFixture(t)
  const moved = {}
  for (const [id, file] of Object.entries(gbFiles).reverse()) {
    moved[id] = 'moved ' + id
    fs.copyFileSync(join(source, file), join(root, moved[id]))
  }
  const original = verifyGbInputs()
  assert.deepEqual(verifyGbInputs(root, moved), original)
  stageGbInputs(dir)
  verifyStagedGbInputs(dir)
  for (const [id, bytes] of Object.entries(original)) {
    const changed = Buffer.from(bytes)
    changed[0] ^= 1
    const file = join(dir, id)
    fs.writeFileSync(file, changed)
    assert.throws(() => verifyStagedGbInputs(dir), /fingerprint/)
    fs.writeFileSync(file, bytes)
    if (moved[id]) {
      fs.writeFileSync(join(root, moved[id]), changed)
      assert.throws(() => verifyGbInputs(root, moved), /fingerprint/)
      fs.writeFileSync(join(root, moved[id]), bytes)
    }
  }
  verifyStagedGbInputs(dir)
})

test('a matching local receipt cannot authorize a modified archive', t => {
  const {dir} = storageFixture(t)
  const archive = join(dir, 'mgba_libretro.a')
  const receipt = join(dir, 'receipt.json')
  const bytes = fs.readFileSync(join(source, cache, 'mgba_libretro.a'))
  assert.equal(checksum(bytes), gbArchiveHash)
  fs.writeFileSync(archive, bytes)
  fs.writeFileSync(receipt, JSON.stringify({key, hash:gbArchiveHash}))
  assert.equal(verifyGbCache(dir, key), true)
  assert.equal(verifyGbCache(dir, fingerprintId(candidateBuild)), false)
  bytes[bytes.length - 1] ^= 1
  fs.writeFileSync(archive, bytes)
  fs.writeFileSync(receipt, JSON.stringify({key, hash:checksum(bytes)}))
  assert.equal(verifyGbCache(dir, key), false)
})

test('the stage probe rejects links and stale binaries before binding the reviewed GB core', async t => {
  const native = join(source, '.native')
  const dir = fs.mkdtempSync(join(native, 'build.ab'))
  t.after(() => fs.rmSync(dir, {recursive:true, force:true}))
  const file = join(dir, library)
  const probe = () => inspectGbStage(basename(dir))
  await assert.rejects(inspectGbStage('../.native'), /Invalid build stage/)
  fs.symlinkSync(join(native, library), file)
  await assert.rejects(probe(), /Invalid staged bridge/)
  fs.unlinkSync(file)
  fs.copyFileSync(join(native, 'bridge.dylib'), file)
  await assert.rejects(probe(), /GB bridge fingerprint/)
  const bytes = fs.readFileSync(join(native, library))
  assert.equal(checksum(bytes), gbBridgeHash)
  const changed = Buffer.from(bytes)
  changed[changed.length - 1] ^= 1
  fs.writeFileSync(file, changed)
  await assert.rejects(probe(), /GB bridge fingerprint/)
  fs.writeFileSync(file, bytes)
  assert.deepEqual(await probe(), gbBuild)
  const nm = args => execFileSync('nm', [...args, file], {encoding:'utf8'})
  const exported = nm(['-gjU']).trim().split('\n').sort()
  assert.deepEqual(exported, ['_gb_aspect', '_gb_build', '_gb_close', '_gb_fps', '_gb_frame_status',
    '_gb_get_clock', '_gb_height', '_gb_model', '_gb_open', '_gb_ram_controller', '_gb_ram_size', '_gb_read_frame',
    '_gb_read_ram', '_gb_reset', '_gb_reset_audio', '_gb_restore', '_gb_sample_rate', '_gb_save',
    '_gb_set_clock', '_gb_state_size', '_gb_step', '_gb_width', '_gb_write_ram'])
  const symbols = nm(['-jU'])
  assert.match(symbols, /^_GBCoreCreate$/m)
  assert.match(symbols, /^_GBSavestateVersion$/m)
  assert.doesNotMatch(symbols, /^_(GBACoreCreate|GBASavestateVersion|sound_.*|gba_.*)$/m)
})

test('clean and cached GB builds agree and failed staging preserves every installed library', t => {
  const {root, env} = storageFixture(t)
  const cwd = join(fs.realpathSync(root), 'local install')
  const native = join(cwd, '.native')
  fs.mkdirSync(native, {recursive:true, mode:0o700})
  for (const file of ['src','scripts','native','build-core.sh','.node-version','package.json',
    'package-lock.json','terminal.mjs'])
    fs.cpSync(join(source, file), join(cwd, file), {recursive:true})
  fs.symlinkSync(join(source, 'node_modules'), join(cwd, 'node_modules'))
  assert.ok(fs.statSync(mgba).isDirectory())
  fs.mkdirSync(join(root, 'Developer'))
  fs.symlinkSync(mgba, join(root, 'Developer/termgba-mgba'))
  const gbaCache = '.native/core-' + fingerprintId(candidateBuild)
  if (fs.existsSync(join(source, gbaCache)))
    fs.cpSync(join(source, gbaCache), join(cwd, gbaCache), {recursive:true})
  const build = success => {
    const result = spawnSync('npm', ['run','core'], {cwd, encoding:'utf8', maxBuffer:8 << 20,
      env:{...env, PATH:cwd + ':' + env.PATH, npm_config_offline:'true',
        npm_config_update_notifier:'false', GIT_ALLOW_PROTOCOL:'file', GIT_OPTIONAL_LOCKS:'0'}})
    assert.ifError(result.error)
    if (success) {
      assert.equal(result.status, 0, result.stderr.slice(-1200))
      const reports = result.stdout.trim().split('\n').slice(-2).map(line => JSON.parse(line))
      assert.deepEqual(reports, [gbBuild, candidateBuild])
      assert.equal(checksum(fs.readFileSync(join(native, library))), gbBridgeHash)
    } else assert.notEqual(result.status, 0)
    return result
  }
  assert.doesNotMatch(build(true).stdout, /Reused verified GB archive/)
  assert.ok(verifyGbCache(join(cwd, cache), key))
  assert.ok(build(true).stdout.includes('Reused verified GB archive ' + key))
  const installed = () => ['audio.dylib', 'bridge.dylib', library, 'audio-probe'].map(name => {
    const path = join(native, name)
    return [fs.lstatSync(path).ino, checksum(fs.readFileSync(path))]
  })
  const before = installed()
  function reject(error) {
    assert.match(build(false).stderr, error)
    assert.deepEqual(installed(), before)
    assert.ok(!fs.readdirSync(native).some(name => name.startsWith('build.')))
    assert.ok(!fs.readdirSync(cwd).some(name => name.startsWith('.native-next.')))
  }

  const bridge = join(cwd, gbFiles['gb-bridge.c'])
  fs.appendFileSync(bridge, '\n')
  reject(/GB source or patch fingerprint/)
  fs.copyFileSync(join(source, gbFiles['gb-bridge.c']), bridge)
  fs.writeFileSync(join(cwd, 'cc'), `#!/bin/sh
case "$*" in
  *gb-bridge.c*) exec /usr/bin/cc -Dgb_build=gb_missing "$@" ;;
  *) exec /usr/bin/cc "$@" ;;
esac
`, {mode:0o700})
  reject(/GB bridge fingerprint/)
  fs.unlinkSync(join(cwd, 'cc'))
  fs.writeFileSync(join(cwd, 'mv'), `#!/bin/sh
case "$*" in
  */work/gb-bridge.dylib*) echo 'interrupted GB promotion' >&2; exit 1 ;;
  *) exec /bin/mv "$@" ;;
esac
`, {mode:0o700})
  reject(/interrupted GB promotion/)
})
