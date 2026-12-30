import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {homedir} from 'node:os'
import {basename, join} from 'node:path'
import {inflateRawSync} from 'node:zlib'
import {test} from 'node:test'
import {storageFixture} from '../fixtures/storage.mjs'
import {nativeBuild, openGame, restoreCheckpoint} from '../fixtures/mgba.mjs'
import {expectedBuild, gbBuild, patchBattery, patchRestore, verifyBuild} from '../../src/systems/mgba/compat.mjs'
import {verifyCache} from '../../scripts/build.mjs'
import {boundaryIdentity, checksum, fingerprintId} from '../../src/contracts/records.mjs'
import {cartridgeRom, cartridges, clockRom} from '../fixtures/cartridges.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {countResults, suiteInventory} from '../../scripts/suites.mjs'
import {formula} from '../../scripts/distribution/formula.mjs'
import {releaseCommands, playWindows} from '../../scripts/release-plan.mjs'

test('release counts require every selected file and a matching complete total', t => {
  const {root,env} = storageFixture(t)
  const source = join(import.meta.dirname,'../..')
  const run = (...files) => execFileSync(process.execPath,
    ['--test','--test-reporter=./scripts/suites.mjs',...files],
    {cwd:source,env,encoding:'utf8'}).trim()
  const paths = ['one','two'].map(name => join(fs.realpathSync(root), name+'.mjs'))
  const script = "import {test} from 'node:test'\ntest('ok',()=>{})\n"
  for (const path of paths) fs.writeFileSync(path,script)
  const output = run(...paths)
  const files = output.split('\n').map(line => JSON.parse(line).file).filter(Boolean)
  assert.equal(files.length,2)
  assert.equal(countResults(files,output),2)
  assert.throws(()=>countResults(files,run(paths[0])),/Incomplete/)
  assert.throws(()=>countResults(files,output+'\n'+output),/Incomplete/)
  assert.throws(()=>countResults(files,output.slice(0,output.lastIndexOf('\n'))),/Incomplete/)
  fs.appendFileSync(paths[1],"test.skip('not exercised',()=>{})\n")
  assert.throws(()=>countResults(files,run(...paths)),/Incomplete/)
  fs.appendFileSync(paths[0],"test('private case',()=>{throw Error('private fixture')})\n")
  assert.throws(() => run(paths[0]), error => {
    const report = error.stdout.trim()
    assert.doesNotMatch(report, /private case|private fixture/)
    assert.deepEqual(JSON.parse(report.split('\n')[0]).lines, [3])
    assert.throws(() => countResults([files[0]],report), /Incomplete/)
    return true
  })
})

test('new runner homes cannot race the legacy player in a parallel test', () => {
  const {serial} = suiteInventory()
  for (const path of ['tests/build/boundaries.test.mjs','tests/runtime/sound.test.mjs'])
    assert.ok(serial.includes(path))
})

import {layoutAt,verifyLayout} from '../../scripts/verify-layout.mjs'

for (const [phase, step, second] of [[0,106,'storage'],[1,126,'menus']]) {
  test('frozen Phase '+phase+' accepts only the ordered evidence reports', () => {
    const {retained,added} = layoutAt(step)
    const files = [...retained,...added]
    const report = name => 'docs/verification/phase-'+phase+'/'+name+'.md'
    assert.throws(() => verifyLayout([...files,report(second)],step))
    files.push(report('source'), report(second))
    verifyLayout(files,step)
    assert.throws(() => verifyLayout([...files,report('extra')],step))
    assert.throws(() => verifyLayout(files.slice(1),step))
  })
}

test('release selects every terminal variant and keeps hardware manual', () => {
  const commands = group => group.map(args => args.slice(2).join(' ').split('/').at(-1)).sort()
  const {installed, hardware} = releaseCommands(['gba'])
  assert.deepEqual(commands(installed),[
    'kitty-pty.py','host-pty.py','pane-pty.py','pane-pty.py --home','pane-pty.py --library',
    'matrix-pty.py','library-pty.py','candidate-pty.py','upgrade-pty.py','settings-pty.py',
    'pane-pty.py --candidate-focus','matrix-pty.py --candidate-focus','import-pty.py','phase-0.mjs',
    'measure.mjs --stall','measure.mjs --play'
  ].sort())
  assert.deepEqual(hardware.map(args => args.join(' ')).sort(),[
    'python3 -B tests/fixtures/matrix-pty.py --live','node --experimental-ffi tools/checks/measure.mjs --stall --device',
    '.native/check-pcm --device','.native/check-pcm-v2 --device',
    'npm run test:audio','caffeinate -i npm run test:audio -- --endurance'
  ].sort())
})

test('release rejects the retired handheld recipes', () => {
  const recipe = formula({version:'0.0.0', file:'tames-test.tar.gz', digest:'0'.repeat(64)})
  assert.match(recipe, /%w\[gba\]\.each/)
  for (const systems of [['gba','gbc','gb'], ['gba','gb'], ['gbc'], []])
    assert.throws(() => releaseCommands(systems), /Unreviewed/)
})

test('release timing checks both speeds against a separate clock', () => {
  const samples = fps => [1,4].map(speed => JSON.stringify({system:'gba',abi:4,speed,elapsed:60000,active:60000,
    frames:Math.round(60*speed*fps)})).join('\n')
  assert.equal(playWindows(samples(59.73),121000,4).length,2)
  for (const system of ['gb','gbc']) {
    const windows = samples(59.73).replaceAll('"gba"', JSON.stringify(system))
    assert.throws(() => playWindows(windows,121000,4), /system/)
  }
  assert.throws(()=>playWindows(samples(59.73),121000,3),/ABI/)
  assert.throws(()=>playWindows(samples(50),121000,4),/rate/)
  const drifting = samples(59.2).replaceAll('"elapsed":60000','"elapsed":60500')
  assert.throws(()=>playWindows(drifting,122000,4),/rate/)
  assert.throws(()=>playWindows(samples(59.73),119000,4),/wall time/)
  assert.throws(()=>playWindows(samples(59.73).split('\n')[0],121000,4),/window/)
})

function checkpoint() {
  const instance = openGame(testRom())
  try {
    assert.deepEqual(instance.build, nativeBuild())
    instance.run(12, 0)
    return instance.checkpoint()
  } finally { instance.close() }
}

test('the explicit ABI 3 build leaves the installed bridge and audio alone', () => {
  const installed = () => ['bridge.dylib','audio.dylib','audio-probe'].map(name => {
    const file = join(import.meta.dirname, '../../.native', name)
    return [fs.lstatSync(file).ino, checksum(fs.readFileSync(file))]
  })
  const before = installed()
  const output = execFileSync('sh', ['build-core.sh','--legacy'], {
    cwd: join(import.meta.dirname, '../..'), encoding:'utf8', maxBuffer:8 << 20
  })
  assert.deepEqual(JSON.parse(output.trim().split('\n').at(-1)), expectedBuild)
  assert.deepEqual(installed(), before)
})

test('the regression library reports the entire native fingerprint and saves it with the checkpoint', () => {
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
  assert.equal(checksum(patchCandidateRestore(code)), candidateBuild.patch)
  assert.throws(() => patchCandidateRestore(patched), /restore source/)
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
import {spawnSync} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import {abi3Inputs, abi4Inputs, candidateBuild, patchCandidateRestore, verifyCandidateBuild} from '../../src/systems/mgba/compat.mjs'
import {expectedAudioBuild, windowsAudioBuild} from '../../src/systems/audio-compat.mjs'
import {abi4Files, stageCandidateInputs, verifyCandidateInputs,
  verifyStagedCandidateInputs} from '../../scripts/inputs.mjs'
import {verifyCandidateCache} from '../../scripts/build.mjs'
import {openAdapter, gbaDescriptor} from '../fixtures/mgba.mjs'
import {candidateBridgePath, openCandidateAdapter, probeCandidateBuild} from '../../src/systems/mgba/load.mjs'
import {inspectBuild, inspectCandidateBuild, inspectCandidateStage, inspectStage} from '../../src/app/probe.mjs'

test('the ABI 4 candidate pin is independent of source paths and rejects tampering before compile', t => {
  const {dir, root} = storageFixture(t)
  assert.equal(candidateBuild.abi, 4)
  assert.equal(candidateBuild.serialization, expectedBuild.serialization)
  assert.equal(candidateBuild.revision, expectedBuild.revision)
  assert.notEqual(candidateBuild.patch, expectedBuild.patch)
  assert.notEqual(fingerprintId(candidateBuild), fingerprintId(expectedBuild))
  assert.equal(fingerprintId(candidateBuild), '208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341')
  assert.equal(new Set([abi3Inputs, abi4Inputs, expectedAudioBuild.inputs]).size, 3)
  assert.deepEqual(verifyCandidateBuild(candidateBuild), candidateBuild)
  assert.throws(() => verifyCandidateBuild(expectedBuild), /incompatible/)
  assert.throws(() => verifyBuild(candidateBuild), /incompatible/)

  const relocated = {}
  for (const [id, file] of Object.entries(abi4Files).reverse()) {
    const name = 'candidate ' + Object.keys(relocated).length
    fs.copyFileSync(file, join(root, name))
    relocated[id] = name
  }
  const original = verifyCandidateInputs()
  assert.deepEqual(verifyCandidateInputs(root, relocated), original)
  stageCandidateInputs(dir)
  verifyStagedCandidateInputs(dir)
  for (const [id, bytes] of Object.entries(original)) {
    const staged = join(dir, id)
    assert.deepEqual(fs.readFileSync(staged), Buffer.from(bytes))
    const altered = Buffer.from(bytes)
    altered[0] ^= 1
    fs.writeFileSync(staged, altered)
    assert.throws(() => verifyStagedCandidateInputs(dir), /fingerprint/)
    fs.writeFileSync(staged, bytes)
    if (!relocated[id]) continue
    const file = join(root, relocated[id])
    fs.writeFileSync(file, altered)
    assert.throws(() => verifyCandidateInputs(root, relocated), /fingerprint/)
    fs.writeFileSync(file, bytes)
  }
  verifyStagedCandidateInputs(dir)

  const cacheDir = join(root, 'candidate-cache')
  fs.mkdirSync(cacheDir)
  const candidateKey = fingerprintId(candidateBuild)
  const archive = join(cacheDir, 'mgba_libretro.a')
  const receipt = join(cacheDir, 'receipt.json')
  assert.equal(verifyCandidateCache(cacheDir, candidateKey), false)
  fs.writeFileSync(archive, 'candidate-core')
  fs.writeFileSync(receipt, JSON.stringify({key: candidateKey, hash: checksum('candidate-core')}))
  assert.equal(verifyCandidateCache(cacheDir, candidateKey), true)
  assert.equal(verifyCandidateCache(cacheDir, fingerprintId(expectedBuild)), false)
  fs.writeFileSync(archive, 'tampered')
  assert.equal(verifyCandidateCache(cacheDir, candidateKey), false)
  const wrong = fingerprintId(expectedBuild)
  fs.writeFileSync(receipt, JSON.stringify({key: wrong, hash: checksum('tampered')}))
  assert.equal(verifyCandidateCache(cacheDir, wrong), false)
})

test('the default build installs ABI 4 while preserving the separate ABI 3 fixture', async () => {
  const repoRoot = fileURLToPath(new URL('../..', import.meta.url))
  const abi3Path = join(repoRoot, '.native', 'legacy', 'bridge.dylib')
  const abi3Before = checksum(fs.readFileSync(abi3Path))
  assert.deepEqual(nativeBuild(), expectedBuild)
  assert.equal(gbaDescriptor.acceptsBuild(candidateBuild), false)

  const runBuild = () => {
    const result = spawnSync('sh', ['build-core.sh'], {
      cwd: repoRoot, encoding: 'utf8', maxBuffer: 8 << 20
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr.slice(-1600))
    return result.stdout
  }
  const firstOut = runBuild()
  const lines = firstOut.trim().split('\n')
  assert.deepEqual(JSON.parse(lines.at(-1)), candidateBuild)

  const secondOut = runBuild()
  assert.match(secondOut, new RegExp('Verified cached mGBA archive ' + fingerprintId(candidateBuild)))

  assert.equal(candidateBridgePath('gba'), join(repoRoot, '.native', 'bridge.dylib'))
  assert.deepEqual(probeCandidateBuild('gba'), {
    system: 'gba', build: candidateBuild, buildId: fingerprintId(candidateBuild)
  })
  assert.deepEqual(await inspectBuild(), await inspectCandidateBuild())
  assert.deepEqual(await inspectBuild(), {
    status: 'ready', adapter: candidateBuild.adapter,
    revision: candidateBuild.revision.slice(0, 12),
    abi: candidateBuild.abi, serialization: candidateBuild.serialization
  })

  // The regression binary still has its original identity.
  assert.equal(checksum(fs.readFileSync(abi3Path)), abi3Before)
  assert.deepEqual(nativeBuild(), expectedBuild)
})

test('the build probe only accepts a local private staging directory', async t => {
  assert.equal(inspectCandidateStage, inspectStage)
  for (const bad of ['..', 'bridge.dylib', 'build.12345678/../', '/tmp/build.12345678', {}, null])
    await assert.rejects(inspectStage(bad), /Invalid build stage/, JSON.stringify(bad))
  const native = join(import.meta.dirname, '../../.native')
  const stage = fs.mkdtempSync(join(native, 'build.ab'))
  t.after(() => fs.rmSync(stage, {recursive: true, force: true}))
  const name = basename(stage)
  const bridge = join(stage, 'bridge.dylib')
  const abi3Path = join(native, 'legacy', 'bridge.dylib')
  for (const target of [abi3Path, join(native, 'bridge.dylib')]) {
    fs.symlinkSync(target, bridge)
    await assert.rejects(inspectStage(name), /Invalid staged bridge/, target)
    fs.unlinkSync(bridge)
  }
  fs.copyFileSync(abi3Path, bridge)
  fs.chmodSync(stage, 0o755)
  await assert.rejects(inspectStage(name), /Invalid staged bridge/)
  fs.chmodSync(stage, 0o700)
  await assert.rejects(inspectStage(name), /incompatible/)
})

test('a library reporting the right fingerprint without core methods fails the stage probe', async t => {
  const stage = fs.mkdtempSync(join(candidateBridgePath('gba'), '..', 'build.ab'))
  t.after(() => fs.rmSync(stage, {recursive:true, force:true}))
  const report = JSON.stringify(JSON.stringify(candidateBuild))
  execFileSync('cc', ['-dynamiclib', '-x', 'c', '-', '-o', join(stage, 'bridge.dylib')], {
    input: `#include <string.h>
      int gba_build(void *dst, unsigned size) {
        const char info[] = ${report};
        if (size < sizeof info) return 0;
        memcpy(dst, info, sizeof info);
        return sizeof info - 1;
      }`
  })
  await assert.rejects(inspectCandidateStage(stage.split('/').at(-1)), /incompatible/)
})

test('only the ABI 3 fixture keeps the original sound and volume API', () => {
  const inspect = file => execFileSync('nm',['-gU',join(import.meta.dirname,'../../.native',file)],
    {encoding:'utf8'})
  const legacy = inspect('legacy/bridge.dylib'), sound = inspect('audio.dylib')
  assert.match(legacy,/ _gba_volume$/m)
  assert.match(legacy,/ _sound_start$/m)
  assert.doesNotMatch(legacy,/ _sound_build$/m)
  const core = inspect('bridge.dylib')
  assert.doesNotMatch(core,/ _(sound_|gba_volume|retro_|tames_)/)
  for (const name of ['build', 'open', 'step', 'seed_cartridge', 'restore'])
    assert.match(core, new RegExp(' _gba_' + name + '$', 'm'))
  assert.match(sound,/ _sound_build$/m)
  assert.match(sound,/ _sound_capacity$/m)
  assert.match(sound,/ _sound_capacity_bytes$/m)
  assert.match(sound,/ _sound_menu_command$/m)
  assert.doesNotMatch(legacy,/ _sound_menu_/m)
  assert.doesNotMatch(legacy,/ _sound_capacity/m)
  assert.doesNotMatch(sound,/ _gba_/)
})

test('ABI 4 preserves ABI 3 v11 state, pictures, battery and clock for identical GBA commands', () => {
  assert.deepEqual([expectedBuild.abi, candidateBuild.abi], [3, 4])
  for (const {id, size} of [...cartridges, {id: 'rtc', size: 65536}]) {
    const rom = id === 'rtc' ? clockRom() : cartridgeRom(id)
    const game = gbaDescriptor.profile.identify(rom)
    function trace(open, build) {
      let now = Date.UTC(2026, 0, 1)
      const player = open(boundaryIdentity(game, build), rom, {civilTime: () => now})
      try {
        assert.deepEqual(player.describe().build, build)
        assert.equal(build.serialization, 11)
        const frames = []
        function play(count, buttons) {
          for (let i = 0; i < count; i++) {
            const {pixels, duplicate} = player.step(buttons)
            frames.push([checksum(pixels), duplicate])
          }
        }
        play(12)
        play(3, ['a'])
        const saved = player.capture()
        const {state, battery, clock} = saved.payloads
        assert.equal(state.readUInt32LE(0), 0x0100000b)
        assert.equal(battery?.length ?? 0, size)
        if (size) assert.equal(battery[1], 0x3c)
        assert.equal(clock?.readBigInt64LE(12), id === 'rtc' ? BigInt(now / 1000) : undefined)

        now += 13000
        play(3, ['b', 'select', 'start'])
        const later = player.capture()
        if (id === 'rtc') {
          assert.equal(later.payloads.clock.readBigInt64LE(12), BigInt(now / 1000))
          assert.equal(later.payloads.battery[65536], 0xa5)
        }
        assert.equal(checksum(player.restore(saved).pixels), saved.hashes.frame)
        assert.deepEqual(player.capture().payloads, saved.payloads)
        play(3, ['start'])
        return {frames, saved: saved.payloads, later: later.payloads, resumed: player.capture().payloads}
      } finally { player.close() }
    }
    const live = trace(openAdapter, expectedBuild)
    assert.deepEqual(trace(openCandidateAdapter, candidateBuild), live, id)
  }
})


test('failed updates preserve the installed pair, device probe and ABI 3 fixture', async t => {
  const {root, env} = storageFixture(t)
  const cwd = fs.realpathSync(root)
  const source = join(import.meta.dirname, '../..')
  const native = join(cwd, '.native')
  const legacy = join(native, 'legacy/bridge.dylib'), core = join(native, 'bridge.dylib')
  const cache = '.native/core-' + fingerprintId(candidateBuild)
  fs.mkdirSync(join(native, 'legacy'), {recursive: true, mode: 0o700})
  for (const name of ['src', 'scripts', 'native', 'build-core.sh', '.node-version', 'package.json',
    'package-lock.json', 'terminal.mjs', 'tests/fixtures/mgba.mjs', '.native/legacy/bridge.dylib'])
    fs.cpSync(join(source, name), join(cwd, name), {recursive: true})
  if (fs.existsSync(join(source, cache))) fs.cpSync(join(source, cache), join(cwd, cache), {recursive:true})
  fs.symlinkSync(join(source, 'node_modules'), join(cwd, 'node_modules'))
  fs.mkdirSync(join(cwd, 'Developer'))
  fs.symlinkSync(join(homedir(), 'Developer/termgba-mgba'), join(cwd, 'Developer/termgba-mgba'))
  Object.assign(env, {PATH:cwd + ':' + env.PATH, GIT_ALLOW_PROTOCOL:'file',
    npm_config_offline:'true', npm_config_cache:process.env.npm_config_cache})
  const build = (status) => {
    const result = spawnSync('sh', ['build-core.sh'], {cwd, env, encoding: 'utf8', maxBuffer: 8 << 20})
    assert.ifError(result.error)
    assert.equal(result.status, status, result.stderr.slice(-1600))
    return result
  }
  build(0)
  const identify = file => [fs.lstatSync(file).ino, checksum(fs.readFileSync(file))]
  const audio = join(native,'audio.dylib')
  const installed = () => [legacy, core, audio, join(native,'gamepad'),
    join(native,'audio-probe'), join(native,'tty-probe'), join(native,'legacy-owner')].map(identify)
  const originalLegacy = checksum(fs.readFileSync(legacy))
  function rejected() {
    const previous = installed()
    const result = build(1)
    assert.deepEqual(installed(), previous)
    assert.ok(!fs.readdirSync(native).some(name => name.startsWith('build.')))
    assert.ok(!fs.readdirSync(cwd).some(name => name.startsWith('.native-next.')))
    return result
  }

  const oldBridge = join(native, 'gb-bridge.dylib'), oldCache = join(native, 'core-' + fingerprintId(gbBuild))
  const tool = join(native, 'local-tool')
  fs.writeFileSync(tool, 'keep')
  fs.writeFileSync(oldBridge, 'old bridge')
  fs.mkdirSync(oldCache)
  fs.writeFileSync(join(oldCache, 'mgba_libretro.a'), 'old archive')
  fs.writeFileSync(join(oldCache, 'receipt.json'), '{}')
  const extra = join(oldCache, 'unexpected')
  fs.writeFileSync(extra, 'keep')
  rejected()
  assert.equal(fs.readFileSync(oldBridge, 'utf8'), 'old bridge')
  assert.equal(fs.readFileSync(join(oldCache, 'mgba_libretro.a'), 'utf8'), 'old archive')
  assert.equal(fs.readFileSync(extra, 'utf8'), 'keep')
  fs.unlinkSync(extra)

  // A cache hit must still validate the complete sound API before promotion.
  const checkAudio = () => spawnSync(process.execPath,
    ['--experimental-ffi','src/systems/audio.mjs'], {cwd,env,encoding:'utf8'})
  fs.writeFileSync(join(cwd,'cc'), `#!/bin/sh
set -e
case "$*" in
  *audio-build.c*) /usr/bin/cc -Dsound_menu_command=sound_missing_menu "$@"
    cp audio.dylib "$HOME/incomplete-audio.dylib" ;;
  *) exec /usr/bin/cc "$@" ;;
esac
`, {mode:0o700})
  rejected()
  assert.deepEqual(JSON.parse(checkAudio().stdout),expectedAudioBuild)
  fs.renameSync(join(cwd,'incomplete-audio.dylib'),audio)
  assert.equal(checkAudio().status,1)
  fs.unlinkSync(join(cwd,'cc'))
  assert.match(build(0).stdout,/Verified cached mGBA archive/)
  assert.deepEqual(JSON.parse(checkAudio().stdout),expectedAudioBuild)
  assert.equal(checksum(fs.readFileSync(legacy)),originalLegacy)
  assert.equal(fs.existsSync(oldBridge), false)
  assert.equal(fs.existsSync(oldCache), false)
  assert.equal(fs.readFileSync(tool, 'utf8'), 'keep')

  // Keep the genuine build report but omit one runtime entry point.
  fs.writeFileSync(join(cwd, 'cc'), `#!/bin/sh
set -e
case "$*" in
  *bridge-v4.c*) /usr/bin/cc -Dgba_seed_cartridge=gba_missing_seed "$@"
    cp .native/build.*/bridge.dylib incomplete.dylib ;;
  *) exec /usr/bin/cc "$@" ;;
esac
`, {mode: 0o700})
  assert.match(rejected().stdout, /Verified cached mGBA archive/)
  const incomplete = join(cwd, 'incomplete.dylib')
  assert.match(execFileSync('nm', ['-gU', incomplete], {encoding: 'utf8'}), / _gba_missing_seed$/m)

  // An otherwise valid, shared receipt must send the build back to CMake.
  fs.linkSync(join(cwd, cache, 'receipt.json'), join(cwd, 'shared-receipt'))
  fs.writeFileSync(join(cwd, 'cmake'), '#!/bin/sh\necho rebuilding >&2\nexit 1\n', {mode: 0o700})
  assert.match(rejected().stderr, /rebuilding/)

  const {loadCandidateAudio} = await import(join(cwd, 'src/systems/audio.mjs'))
  const {loadSound} = await import(join(cwd, 'tests/fixtures/mgba.mjs'))
  for (const [load, expected] of [[loadSound, [500, -250]], [loadCandidateAudio, [250, -125]]]) {
    const {lib, functions: sound} = load()
    try {
      assert.equal(sound.sound_start(1, 65536, 50, 1), 0)
      const pcm = Buffer.alloc(4096 * 4), output = Buffer.alloc(4)
      pcm.writeInt16LE(1000)
      pcm.writeInt16LE(-500, 2)
      assert.equal(sound.sound_submit(pcm, pcm.length), 0)
      assert.equal(sound.sound_read(output, 1), 1)
      assert.deepEqual([output.readInt16LE(), output.readInt16LE(2)], expected)
    } finally { sound.sound_close(); lib.close() }
  }

  // Probe in fresh processes so a mapped library cannot mask a swap.
  const probe = () => spawnSync(process.execPath,
    ['--experimental-ffi', 'src/app/probe.mjs', 'gba'], {cwd, env}).status
  const probeLegacy = () => spawnSync(process.execPath,
    ['--experimental-ffi', '--input-type=module', '-e',
      "import {probeBuild} from './tests/fixtures/mgba.mjs'; probeBuild('gba')"], {cwd,env}).status
  assert.equal(probe(), 0)
  assert.equal(probeLegacy(), 0)
  fs.renameSync(core, legacy)
  fs.renameSync(incomplete, core)
  assert.equal(probe(), 1)
  assert.equal(probeLegacy(), 1)
})

import {pathToFileURL} from 'node:url'
import {hash} from 'node:crypto'
import {registerWindowsStage, verifyWindowsStage} from '../../scripts/inputs.mjs'
import {checkWindowsRegistration, fileServiceInputs, gamepadInputs, imageReaderInputs, registry,
  restrictionInputs, systemDescriptor, windowsBuild} from '../../src/systems/registry.mjs'
import {checkFileImports} from '../../src/systems/adapter.mjs'
import {coreSettings} from '../../src/systems/mgba/compat.mjs'
import {fceumm,nesBuild,windowsFceumm,windowsNes,windowsNesInputs} from '../../src/systems/nes.mjs'

function windowsReceipts() {
  const tool = {version:'fixture',sha256:checksum('node')}
  const tools = Object.fromEntries(['node','npm','gcc','ar','ld','mingw32-make'].map(name => [name,tool]))
  const common = {common:'verified',target:'win32-x64',windows:'26300',ntfs:true,terminal:'1.25',
    recipe:checksum('recipe'),tools,lock:checksum('lock'),ffi:true,opentui:'0.9.19',dll:checksum('dll')}
  const gba = {gba:'verified',revision:candidateBuild.revision,sha256:checksum('mgba'),cmake:tool,
    bridge:checksum('bridge'),frame:checksum('frame'),options:coreSettings,
    patches:{battery:coreSettings.batteryPatch,restore:candidateBuild.patch}}
  const nes = {nes:'verified',revision:nesBuild.revision,sha256:checksum('fceumm'),
    host:checksum('host'),header:checksum('header'),options:fceumm.options,patches:[]}
  return {common,gba,nes}
}

test('Windows gamepad pins the recipe, registration and controller image independently of audio and cores', t => {
  const {dir} = storageFixture(t)
  const source = fs.readFileSync(join(import.meta.dirname,'../../native/windows/gamepad.c'))
  const flags = ['-std=c11','-m64','-O2','-Wall','-Wextra','-Werror','-ffreestanding',
    '-fno-stack-protector','-nostdlib','-shared','-Wl,--entry,0','-Wl,--no-insert-timestamp',
    '-lkernel32','-ladvapi32','-luser32','-lwtsapi32','-lxinput1_4']
  assert.equal(inputDigest({'gamepad.c':source,'gamepad.options':JSON.stringify(flags)}),gamepadInputs)
  const {common,gba} = windowsReceipts()
  const verifier = {abi:1,inputs:imageReaderInputs,digest:checksum('reader')}
  const files = {abi:1,inputs:fileServiceInputs,digest:checksum('service')}
  const gamepad = {abi:1,inputs:gamepadInputs,digest:checksum('gamepad')}
  const audio = {...windowsAudioBuild,probe:'sound_endpoint',digest:checksum('audio')}
  const restriction = {abi:1,inputs:restrictionInputs,digest:checksum('restriction')}
  const record = {common,cores:{},inventory:checksum('stage'),verifier,files,gamepad,audio,restriction}
  function check(value) {
    const bytes = JSON.stringify(value)
    return checkWindowsRegistration(bytes,checksum(bytes),'win32-x64')
  }
  assert.deepEqual(check(record),{})
  assert.throws(() => check({...record,verifier:null,files:undefined,restriction:undefined,audio:undefined}))
  for (const change of [{abi:2},{inputs:files.inputs},{digest:'bad'},{path:'other'},
    ...[verifier,files,audio,restriction].map(({digest}) => ({digest})),
    {digest:common.dll},{digest:common.tools.node.sha256}])
    assert.throws(() => check({...record,gamepad:{...gamepad,...change}}))
  assert.throws(() => check({...record,cores:{gba:{source:gba,build:windowsBuild(common,'gba',gba),
    images:{'bridge.dll':gamepad.digest}}}}),/Windows images/)
  const register = include => registerWindowsStage(dir,{common,plans:{},files:{},verifier,
    fileService:files,...(include && {gamepad})})
  fs.mkdirSync(join(dir,'images'))
  fs.writeFileSync(join(dir,'images/images.dll'),'reader')
  fs.writeFileSync(join(dir,'images/files.dll'),'service')
  const path = join(dir,'images/gamepad.dll')
  assert.throws(() => register(true),/Incomplete Windows helper/)
  fs.writeFileSync(path,'other')
  assert.throws(() => register(true),/Incomplete Windows helper/)
  fs.writeFileSync(path,'gamepad')
  assert.throws(() => register(false),/Unexpected Windows images/)
  const pin = register(true)
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir,'registration.json'))).gamepad,gamepad)
  fs.appendFileSync(path,'changed')
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
})

test('Windows restriction pins the build recipe and exact helper without enabling a core',t => {
  const {dir} = storageFixture(t)
  const source = fs.readFileSync(join(import.meta.dirname,'../../native/windows/restrict.c'))
  const flags = ['-std=c11','-m64','-O2','-Wall','-Wextra','-Werror','-ffreestanding',
    '-fno-stack-protector','-nostdlib','-shared','-Wl,--entry,0','-Wl,--no-insert-timestamp',
    '-lkernel32','-ladvapi32','-lntdll']
  assert.equal(inputDigest({'restrict.c':source,'restrict.options':JSON.stringify(flags)}),restrictionInputs)
  const {common} = windowsReceipts()
  const verifier = {abi:1,inputs:imageReaderInputs,digest:checksum('reader')}
  const files = {abi:1,inputs:fileServiceInputs,digest:checksum('service')}
  const restriction = {abi:1,inputs:restrictionInputs,digest:checksum('restriction')}
  const record = {common,cores:{},inventory:checksum('stage'),verifier,files,restriction}
  function check(value) {
    const bytes = JSON.stringify(value)
    return checkWindowsRegistration(bytes,checksum(bytes),'win32-x64')
  }
  assert.deepEqual(check(record),{})
  assert.throws(() => check({...record,verifier:null,files:undefined}))
  for (const change of [{abi:2},{inputs:files.inputs},{digest:files.digest},{digest:'bad'},{path:'other'}])
    assert.throws(() => check({...record,restriction:{...restriction,...change}}))
  const register = () => registerWindowsStage(dir,{common,plans:{},files:{},verifier,fileService:files,restriction})
  fs.mkdirSync(join(dir,'images'))
  fs.writeFileSync(join(dir,'images/images.dll'),'reader')
  fs.writeFileSync(join(dir,'images/files.dll'),'service')
  const path = join(dir,'images/restrict.dll')
  assert.throws(register,/Incomplete Windows helper/)
  fs.writeFileSync(path,'wrong')
  assert.throws(register,/Incomplete Windows helper/)
  fs.writeFileSync(path,'restriction')
  const pin = register()
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir,'registration.json'))).restriction,restriction)
  fs.appendFileSync(path,'changed')
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
})

test('Windows audio registration requires both helpers, the exact interface and a matching image', t => {
  const {dir} = storageFixture(t)
  const {common} = windowsReceipts()
  const verifier = {abi:1,inputs:imageReaderInputs,digest:checksum('reader')}
  const files = {abi:1,inputs:fileServiceInputs,digest:checksum('service')}
  const audio = {...windowsAudioBuild,probe:'sound_endpoint',digest:checksum('audio')}
  const record = {common,cores:{},inventory:checksum('stage'),verifier,files,audio}
  function check(value) {
    const bytes = JSON.stringify(value)
    return checkWindowsRegistration(bytes,checksum(bytes),'win32-x64')
  }
  assert.deepEqual(check(record),{})
  assert.throws(() => check({...record,verifier:null,files:undefined}))
  for (const change of [{abi:4},{inputs:files.inputs},{digest:files.digest},{digest:common.dll},
    {probe:'other'},{path:'audio.dll'},{digest:'malformed'}])
    assert.throws(() => check({...record,audio:{...audio,...change}}))
  const register = include => registerWindowsStage(dir,{common,plans:{},files:{},verifier,
    fileService:files,...(include && {audio})})
  fs.mkdirSync(join(dir,'images'))
  fs.writeFileSync(join(dir,'images/images.dll'),'reader')
  fs.writeFileSync(join(dir,'images/files.dll'),'service')
  assert.throws(() => register(true),/Incomplete Windows helper/)
  const path = join(dir,'images/audio.dll')
  fs.writeFileSync(path,'other')
  assert.throws(() => register(true),/Incomplete Windows helper/)
  fs.writeFileSync(path,'audio')
  assert.throws(() => register(false),/Unexpected Windows images/)
  const pin = register(true)
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir,'registration.json'))).audio,audio)
  fs.appendFileSync(path,'changed')
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
})

test('Windows file service requires its exact recipe and a registered verifier', () => {
  const {common} = windowsReceipts()
  const input = {common,cores:{},inventory:checksum('stage'),verifier:null}
  const files = {abi:1,inputs:fileServiceInputs,digest:checksum('files')}
  const verifier = {abi:1,inputs:imageReaderInputs,digest:checksum('images')}
  function check(record) {
    const bytes = JSON.stringify(record)
    return checkWindowsRegistration(bytes,checksum(bytes),'win32-x64')
  }
  assert.deepEqual(check(input),{})
  assert.deepEqual(check({...input,verifier,files}),{})
  assert.throws(() => check({...input,files}))
  assert.throws(() => check({...input,verifier}))
  for (const change of [{abi:2},{inputs:imageReaderInputs},{digest:verifier.digest},
    {digest:'invalid'},{path:'files.dll'}])
    assert.throws(() => check({...input,verifier,files:{...files,...change}}))
})

test('Windows file service accepts exactly the three verified system imports', () => {
  function check(...imports) {
    const names = Buffer.alloc(8192)
    imports.forEach((name,i) => names.write(name,i*128))
    checkFileImports(names,imports.length)
  }
  const expected = ['ADVAPI32.dll','KERNEL32.dll','ntdll.dll']
  check(...expected)
  assert.throws(() => check(...expected.slice(1)))
  assert.throws(() => check(...expected,'USER32.dll'))
  assert.throws(() => check(...expected.slice(1),'kernel32.dll'))
  assert.throws(() => check(...expected.slice(1),'USER32.dll'))
  assert.throws(() => checkFileImports(Buffer.alloc(8192),-1))
})

test('Windows helper inventory rejects missing and substituted file service images', t => {
  const {dir} = storageFixture(t)
  const {common} = windowsReceipts()
  const verifier = {abi:1,inputs:imageReaderInputs,digest:checksum('reader')}
  const fileService = {abi:1,inputs:fileServiceInputs,digest:checksum('service')}
  const register = () => registerWindowsStage(dir,{common,plans:{},files:{},verifier,fileService})
  fs.mkdirSync(join(dir,'images'))
  fs.writeFileSync(join(dir,'images/images.dll'),'reader')
  const file = join(dir,'images/files.dll')
  assert.throws(register,/Incomplete Windows helper/)
  fs.writeFileSync(file,'wrong')
  assert.throws(register,/Incomplete Windows helper/)
  fs.writeFileSync(file,'service')
  const pin = register()
  assert.deepEqual(JSON.parse(fs.readFileSync(join(dir,'registration.json'))).files,fileService)
  fs.appendFileSync(file,'changed')
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
})

test('Windows GBA linking cannot change the public registry or grant a DLL by name', () => {
  const {profile,factory,builds,bridge} = registry.resolve('gba')
  assert.deepEqual(registry.ids,['gba'])
  assert.equal(bridge,'bridge.dylib')
  assert.deepEqual(builds,[candidateBuild])
  assert.throws(() => systemDescriptor({profile,factory,builds,bridge:'bridge.dll'}),/bridge basename/)
})

test('Windows NES linking cannot expose the trial or grant either DLL by name', () => {
  const {common,nes} = windowsReceipts()
  const build = windowsBuild(common,'nes',nes)
  assert.equal(build.patch,checksum(JSON.stringify({target:common.target,tools:common.tools,
    source:nes,recipe:windowsNesInputs})))
  assert.deepEqual(registry.ids,['gba'])
  assert.deepEqual(registry.candidates('.nes'),[])
  const libretro = windowsFceumm({'libretro-host.dll':checksum('host'),'fceumm.dll':checksum('core')})
  const spec = {profile:windowsNes(build),factory:'libretro',builds:[build],libretro}
  for (const bridge of ['libretro-host.dll','libretro-host.dylib'])
    assert.throws(() => systemDescriptor({...spec,bridge}),/bridge basename/)
})

test('Windows staging binds verified copies to the private registry in each process', async t => {
  const {root,env} = storageFixture(t)
  const stage = () => fs.mkdtempSync(join(root,'stage-'))
  const checkout = join(root,'checkout')
  function input(file, bytes) {
    const path = join(checkout,file)
    fs.mkdirSync(join(path,'..'),{recursive:true})
    fs.writeFileSync(path,bytes)
    return path
  }
  for (const file of ['src','terminal.mjs','scripts/inputs.mjs','scripts/verify-layout.mjs','scripts/history.mjs'])
    fs.cpSync(file,join(checkout,file),{recursive:true})
  const {stageWindows} = await import(pathToFileURL(join(checkout,'scripts/inputs.mjs')))
  const {common,gba,nes} = windowsReceipts()
  const lock = JSON.stringify({packages:{fixture:{resolved:'fixture.tgz',
    integrity:'sha512-' + hash('sha512','package','base64')}}})
  common.lock = checksum(lock)
  input('package-lock.json',lock)
  input('fixture.tgz','package')
  input('node_modules/@opentui/core-win32-x64/opentui.dll','dll')
  input('native/mgba/bridge-v4.c','bridge')
  input('native/mgba/frame.h','frame')
  input('native/libretro/host.c','host')
  const node = input('node.exe','node')
  const reports = (...records) => records.map(record => JSON.stringify(record)).join('\r\n')
  const args = {Core:'gba',Reports:reports(common,gba),Recipe:input('recipe','recipe'),
    MgbaTar:input('gba.tar','mgba'),Packages:checkout}
  const dir = stage()
  assert.throws(() => stageWindows(stage(),{...args,Audio:'1'},node),/Windows audio build/)
  for (const change of [{Gba:'1'},{Gba:'0',UcrtBin:root},{Gba:'1',Core:'common',UcrtBin:root}])
    assert.throws(() => stageWindows(stage(),{...args,...change},node),/Windows GBA build/)
  for (const change of [{Nes:'1',Core:'nes'},{Nes:'0',Core:'nes',UcrtBin:root},{Nes:'1',UcrtBin:root}])
    assert.throws(() => stageWindows(stage(),{...args,...change},node),/Windows NES build/)
  const pin = stageWindows(dir,args,node)
  const registration = join(dir,'registration.json')
  const {cores} = JSON.parse(fs.readFileSync(registration))
  assert.equal(checksum(fs.readFileSync(registration)),pin)
  assert.deepEqual(Object.keys(cores),['gba'])
  assert.equal(cores.gba.images,null)
  assert.equal(fs.readFileSync(join(dir,'inputs/gba/source.tar'),'utf8'),'mgba')
  assert.ok(fs.readFileSync(join(dir,'inputs/gba/build-info.h'),'utf8').includes(JSON.stringify(JSON.stringify(cores.gba.build))))
  assert.throws(() => stageWindows(dir,args,node), /empty/)
  assert.throws(() => stageWindows(stage(),{...args,Core:'all'},node), /Incomplete/)
  const both = stage()
  stageWindows(both,{...args,Core:'all',Reports:reports(common,gba,nes),FceummTar:input('nes.tar','fceumm')},node)
  fs.writeFileSync(join(root,'registration.json'),'decoy')
  const run = (arch,base = both) => spawnSync(process.execPath,['--input-type=module','-e',`
    // Keep the fixture's host-specific CMake settings when simulating just the registry target.
    const url = new URL(${JSON.stringify(pathToFileURL(join(base,'src/systems/registry.mjs')).href)})
    await import(new URL('./mgba/compat.mjs',url))
    Object.defineProperty(process,'platform',{value:'win32'})
    Object.defineProperty(process,'arch',{value:${JSON.stringify(arch)}})
    const {registry,v2Registry,windowsCores,bridgeRecord} = await import(url)
    if (registry !== v2Registry || registry.ids.length) throw Error('unexpected activation')
    for (const desc of registry.descriptors.filter(d => d.status === 'disabled')) {
      if (registry.authorize(desc.system,'probe').allowed) throw Error('unsafe registration')
      if (!windowsCores[desc.system] && !desc.builds.length) continue
      if (!Object.isFrozen(windowsCores[desc.system].build)) throw Error('mutable registration')
      try { bridgeRecord(desc) } catch { console.log(desc.system,desc.defaultBuildId) }
    }
  `],{cwd:root,env,encoding:'utf8'})
  const expected = ['gba','nes'].map(system => system + ' ' +
    fingerprintId(windowsBuild(common,system,system === 'gba' ? gba : nes))).join('\n')
  for (let i = 0; i < 2; i++) {
    const child = run('x64')
    assert.equal(child.status,0,child.stderr)
    assert.equal(child.stdout.trim(),expected)
  }
  assert.equal(run('x64',dir).stdout.trim(),expected.split('\n')[0])
  // A complete set of linked images from an unapproved build still cannot probe.
  const linked = stage(), files = {}
  for (const path of fs.readdirSync(join(dir,'src'),{recursive:true})) {
    const file = 'src/'+path.replaceAll('\\','/')
    if (file === 'src/systems/registry.mjs' || !fs.statSync(join(dir,file)).isFile()) continue
    fs.mkdirSync(join(linked,file,'..'),{recursive:true})
    fs.copyFileSync(join(dir,file),join(linked,file))
    files[file] = checksum(fs.readFileSync(join(linked,file)))
  }
  fs.mkdirSync(join(linked,'images'))
  function image(name,inputs) {
    fs.writeFileSync(join(linked,'images',name),name)
    return {abi:1,inputs,digest:checksum(name)}
  }
  image('bridge.dll')
  const images = {'libretro-host.dll':image('libretro-host.dll').digest,'fceumm.dll':image('fceumm.dll').digest}
  const plans = {gba:cores.gba,nes:{source:nes,build:windowsBuild(common,'nes',nes),images}}
  registerWindowsStage(linked,{common,plans,files,verifier:image('images.dll',imageReaderInputs),
    fileService:image('files.dll',fileServiceInputs),restriction:image('restrict.dll',restrictionInputs)},['gba','nes'])
  const inactive = run('x64',linked)
  assert.equal(inactive.status,0,inactive.stderr)
  assert.equal(inactive.stdout.trim(),expected)
  assert.match(run('arm64').stderr,/Windows target/)
  fs.copyFileSync(registration,join(both,'registration.json'))
  assert.match(run('x64').stderr,/registration digest/)
  fs.writeFileSync(join(dir,'inputs/gba/source.tar'),'altered')
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
  input('gba.tar','changed')
  const failed = stage()
  assert.throws(() => stageWindows(failed,args,node), /Changed Windows input/)
  assert.ok(!fs.existsSync(join(failed,'registration.json')))
  input('fixture.tgz','changed')
  assert.throws(() => stageWindows(stage(),args,node), /Changed Windows package/)
})

test('Windows registration separates pre-link identity from exact complete image sets', t => {
  const {dir} = storageFixture(t)
  const {common,gba,nes} = windowsReceipts()
  const plans = {gba:{source:gba,build:windowsBuild(common,'gba',gba)},
    nes:{source:nes,build:windowsBuild(common,'nes',nes),
      images:{'libretro-host.dll':checksum('second'),'fceumm.dll':checksum('third')}}}
  assert.notEqual(fingerprintId(plans.gba.build),fingerprintId(candidateBuild))
  assert.notEqual(fingerprintId(plans.nes.build),fingerprintId(nesBuild))
  const images = join(dir,'images')
  fs.mkdirSync(images)
  fs.writeFileSync(join(images,'bridge.dll'),'first')
  fs.writeFileSync(join(images,'libretro-host.dll'),'second')
  const finish = () => registerWindowsStage(dir,{common,plans,files:{}},['gba','nes'])
  assert.throws(finish,/Incomplete/)
  assert.ok(!fs.existsSync(join(dir,'registration.json')))
  fs.writeFileSync(join(images,'fceumm.dll'),'substitution')
  assert.throws(finish,/Changed Windows NES image/)
  fs.writeFileSync(join(images,'fceumm.dll'),'third')
  const pin = finish()
  const bytes = fs.readFileSync(join(dir,'registration.json'))
  const records = checkWindowsRegistration(bytes,pin,'win32-x64')
  assert.deepEqual(records.gba.images,{'bridge.dll':checksum('first')})
  assert.deepEqual(records.nes.images,{'libretro-host.dll':checksum('second'),'fceumm.dll':checksum('third')})
  assert.deepEqual(records.gba.build,plans.gba.build)
  assert.deepEqual(records.nes.build,plans.nes.build)
  fs.writeFileSync(join(images,'bridge.dll'),'replaced')
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
  fs.writeFileSync(join(images,'bridge.dll'),'first')
  fs.unlinkSync(join(images,'fceumm.dll'))
  assert.throws(() => verifyWindowsStage(dir,pin),/incomplete/)
  for (const mutate of [
    data => data.common.target = 'linux-x64',
    data => data.cores.gba.build.abi++,
    data => data.cores.nes.source.options.fceumm_region = 'PAL',
    data => data.cores.nes.images['other.dll'] = checksum('extra'),
    data => delete data.cores.nes.images['fceumm.dll'],
    data => data.cores.gba.status = 'enabled',
    data => data.cores.gb = data.cores.gba
  ]) {
    const data = JSON.parse(bytes)
    mutate(data)
    const changed = JSON.stringify(data)
    assert.throws(() => checkWindowsRegistration(changed,checksum(changed),'win32-x64'))
  }
})
