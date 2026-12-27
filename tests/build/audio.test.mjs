import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {basename, join, resolve} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {inputDigest} from '../../scripts/inputs.mjs'
import {audioFiles, audioOptions, expectedAudioBuild} from '../../src/systems/audio-compat.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const source = resolve(import.meta.dirname, '../..')

// Only the two audio modules exist in this disposable installation. The child
// runs elsewhere and neither a bridge nor a native fallback is available.
function fixture(t) {
  const {root, env, snapshot} = storageFixture(t)
  const install = join(fs.realpathSync(root), 'Audio only')
  const systems = join(install, 'src/systems')
  const candidate = join(install, '.native/candidate')
  fs.mkdirSync(systems, {recursive: true})
  fs.mkdirSync(candidate, {recursive: true, mode: 0o700})
  for (const file of ['audio.mjs', 'audio-compat.mjs'])
    fs.copyFileSync(join(source, 'src/systems', file), join(systems, file))
  const url = pathToFileURL(join(systems, 'audio.mjs')).href
  const stage = () => fs.mkdtempSync(join(candidate, 'build.ab'))

  // Rebuild from the pinned bytes. Only the negative cases deliberately
  // compile an inconsistent identity, outside the production build path.
  function compile(dir, {abi, inputs} = expectedAudioBuild) {
    const files = {}
    for (const [id, path] of Object.entries(audioFiles))
      files[id] = fs.readFileSync(join(source, path))
    assert.equal(inputDigest({...files, 'audio.options': JSON.stringify(audioOptions)}),
      expectedAudioBuild.inputs)
    if (abi !== expectedAudioBuild.abi)
      files['sound.h'] = files['sound.h'].toString()
        .replace('SOUND_ABI = ' + expectedAudioBuild.abi, 'SOUND_ABI = ' + abi)
    for (const [id, bytes] of Object.entries(files))
      fs.writeFileSync(join(dir, id), bytes, {flag: 'wx'})
    execFileSync('cc', [...audioOptions.library, '-DTAMES_AUDIO_INPUTS=' + JSON.stringify(inputs),
      'audio-build.c', 'sound.c', '-o', 'audio.dylib'], {cwd: dir, env})
  }
  return {root, env, snapshot, candidate, url, stage, compile}
}

test('staged and promoted audio load without an emulator and accept offline stereo', async t => {
  const f = fixture(t)
  const stage = f.stage()
  f.compile(stage)
  const {probeStagedAudio} = await import(f.url)
  assert.deepEqual(probeStagedAudio(basename(stage)), expectedAudioBuild)
  const file = join(f.candidate, 'audio.dylib')
  fs.renameSync(join(stage, 'audio.dylib'), file)
  execFileSync(process.execPath, ['--experimental-ffi', '--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import {syncBuiltinESMExports} from 'node:module'
    const ffi = process.getBuiltinModule('node:ffi')
    const open = ffi.dlopen, seen = []
    ffi.dlopen = function(path, symbols) {
      seen.push(path)
      assert.ok(Object.keys(symbols).every(name => name.startsWith('sound_')))
      return open.apply(this, arguments)
    }
    syncBuiltinESMExports()
    const {loadCandidateAudio} = await import(process.argv[1])
    const {lib, functions: s} = loadCandidateAudio()
    try {
      assert.deepEqual(seen, [process.argv[2]])
      assert.equal(s.sound_start(1, 65536, 60, 1), 0)
      const samples = Buffer.alloc(3276 * 4)
      samples.writeInt16LE(1000)
      samples.writeInt16LE(-500, 2)
      assert.equal(s.sound_submit(samples, samples.length), 0)
      assert.equal(s.sound_depth(), 3276)
      const output = Buffer.alloc(4)
      assert.equal(s.sound_read(output, 1), 1)
      assert.deepEqual([output.readInt16LE(), output.readInt16LE(2)], [600, -300])
      assert.equal(s.sound_played(), 1)
      assert.equal(s.sound_device_changed(), 0)
      // Start the menu in an installation that contains no emulator at all.
      assert.equal(s.sound_menu_start(1), 0)
      assert.equal(s.sound_read(output, 1), 0)
      assert.equal(output.readInt32LE(), 0)
      assert.equal(s.sound_menu_command(1, 2, 60), 0)
      assert.equal(s.sound_read(output, 1), 1)
      assert.notEqual(output.readInt16LE(), 0)
      assert.deepEqual(seen, [process.argv[2]])
    } finally {
      s.sound_close()
      lib.close()
    }
  `, f.url, file], {cwd: f.root, env: f.env})
  assert.deepEqual(f.snapshot(), [])
})

test('a different ABI or stale source digest fails even with every audio symbol', async t => {
  const f = fixture(t)
  const {probeStagedAudio} = await import(f.url)
  for (const bad of [{abi: expectedAudioBuild.abi + 1}, {inputs: '0'.repeat(64)}]) {
    const stage = f.stage()
    f.compile(stage, {...expectedAudioBuild, ...bad})
    assert.throws(() => probeStagedAudio(basename(stage)), /Incompatible audio library/)
  }
})

test('audio rejects arbitrary stage names, shared directories and redirected libraries', async t => {
  const f = fixture(t)
  const {probeStagedAudio, loadCandidateAudio} = await import(f.url)
  for (const name of [null, undefined, {}, '..', '/tmp/build.12345678', 'build.12345678/..', 'build.1234567'])
    assert.throws(() => probeStagedAudio(name), /Invalid audio stage/)

  const stage = f.stage()
  const inspect = () => probeStagedAudio(basename(stage))
  const file = join(stage, 'audio.dylib')
  const other = join(f.root, 'outside')
  fs.writeFileSync(other, 'invalid')
  fs.symlinkSync(other, file)
  assert.throws(inspect, /Invalid audio library/)
  fs.unlinkSync(file)
  fs.linkSync(other, file)
  assert.throws(inspect, /Invalid audio library/)
  fs.chmodSync(stage, 0o755)
  assert.throws(inspect, /Invalid audio directory/)
  fs.symlinkSync(stage, join(f.candidate, 'build.12345678'))
  assert.throws(() => probeStagedAudio('build.12345678'), /Invalid audio directory/)
  fs.renameSync(f.candidate, f.candidate + '-moved')
  fs.symlinkSync(f.candidate + '-moved', f.candidate)
  assert.throws(loadCandidateAudio, /Invalid audio directory/)
})

test('audio builds offline and a failed stage preserves both previous outputs', t => {
  const {root, env, snapshot} = storageFixture(t)
  const cwd = join(root, 'No core')
  for (const path of ['src', 'scripts', 'native/audio'])
    fs.cpSync(join(source, path), join(cwd, path), {recursive: true})
  const native = join(cwd, '.native')
  const candidate = join(native, 'candidate')
  // Only the build child sees these faults. Never depend on a working device.
  fs.writeFileSync(join(cwd, 'guard.mjs'), `
    import fs from 'node:fs'
    import cp from 'node:child_process'
    import {join} from 'node:path'
    import {syncBuiltinESMExports} from 'node:module'
    const run = cp.execFileSync, rename = fs.renameSync, fault = process.env.BUILD_FAULT
    cp.execFileSync = (cmd, args, options) => {
      if (cmd.endsWith('/audio-probe')) throw Error('Output device disabled')
      if (fault === 'stale' && cmd === 'cc' && args.at(-1) === 'audio.dylib')
        args = args.map(arg => arg.replace(/[0-9a-f]{64}/, '0'.repeat(64)))
      const result = run(cmd, args, options)
      if (cmd === 'cc' && args.at(-1) === 'audio.dylib') {
        const probe = join(options.cwd, 'audio-probe')
        if (fault === 'link') {
          rename(probe, probe + '.real')
          fs.symlinkSync(probe + '.real', probe)
        }
        if (fault === 'header') fs.appendFileSync(join(options.cwd, 'sound.h'), 'changed')
      }
      return result
    }
    fs.renameSync = (from, to) => {
      if (fault === 'rename' && to.endsWith('/audio.dylib')) throw Error('Blocked promotion')
      rename(from, to)
    }
    syncBuiltinESMExports()
  `)
  const build = (fault = '') => execFileSync(process.execPath,
    ['--import', './guard.mjs', 'scripts/build.mjs', '--audio'],
    {cwd, env: {...env, BUILD_FAULT: fault}, stdio: 'pipe'})
  const files = () => fs.readdirSync(candidate).sort().map(file =>
    [file, fs.lstatSync(join(candidate, file)).ino, fs.readFileSync(join(candidate, file))])
  assert.throws(() => build('rename'), /Blocked promotion/)
  assert.deepEqual(files(), [])
  build()
  const original = files()
  assert.deepEqual(original.map(([name]) => name), ['audio-probe', 'audio.dylib'])
  for (const [fault, reason] of [
    ['rename', /Blocked promotion/],
    ['link', /Invalid staged audio probe/],
    ['stale', /Incompatible audio library/],
    ['header', /Unexpected audio fingerprint/]
  ]) {
    assert.throws(() => build(fault), reason)
    assert.deepEqual(files(), original)
  }
  fs.appendFileSync(join(cwd, audioFiles['sound.c']), '\n')
  assert.throws(build, /Unexpected audio fingerprint/)
  assert.deepEqual(files(), original)
  assert.deepEqual(snapshot(), [])
})

test('the installed probe build needs neither candidate sources nor a usable candidate directory', t => {
  const {root, env} = storageFixture(t)
  for (const name of ['build-core.sh', 'native/audio/audio-probe.c', 'native/macos/tty-probe.c']) {
    fs.mkdirSync(join(root, name, '..'), {recursive: true})
    fs.copyFileSync(join(source, name), join(root, name))
  }
  fs.mkdirSync(join(root, '.native'), {mode: 0o700})
  fs.writeFileSync(join(root, '.native/candidate'), 'blocked')
  execFileSync('sh', ['build-core.sh', '--audio-probe'], {cwd: root, env})
  assert.equal(fs.readFileSync(join(root, '.native/candidate'), 'utf8'), 'blocked')
  for (const name of ['audio-probe', 'tty-probe'])
    fs.accessSync(join(root, '.native', name), fs.constants.X_OK)
})
