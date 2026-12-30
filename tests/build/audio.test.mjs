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
  const native = join(install, '.native')
  fs.mkdirSync(systems, {recursive: true})
  fs.mkdirSync(native, {recursive: true, mode: 0o700})
  for (const file of ['audio.mjs', 'audio-compat.mjs'])
    fs.copyFileSync(join(source, 'src/systems', file), join(systems, file))
  const url = pathToFileURL(join(systems, 'audio.mjs')).href
  const stage = () => fs.mkdtempSync(join(native, 'build.ab'))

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
  return {root, env, snapshot, native, url, stage, compile}
}

test('staged and promoted audio load without an emulator and accept offline stereo', async t => {
  const f = fixture(t)
  const stage = f.stage()
  f.compile(stage)
  const {probeStagedAudio} = await import(f.url)
  assert.deepEqual(probeStagedAudio(basename(stage)), expectedAudioBuild)
  const file = join(f.native, 'audio.dylib')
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
      assert.deepEqual([output.readInt16LE(), output.readInt16LE(2)], [360, -180])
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
  fs.symlinkSync(stage, join(f.native, 'build.12345678'))
  assert.throws(() => probeStagedAudio('build.12345678'), /Invalid audio directory/)
  fs.renameSync(f.native, f.native + '-moved')
  fs.symlinkSync(f.native + '-moved', f.native)
  assert.throws(loadCandidateAudio, /Invalid audio directory/)
})

test('audio builds offline and a failed stage preserves both previous outputs', t => {
  const {root, env, snapshot} = storageFixture(t)
  const cwd = join(root, 'No core')
  for (const path of ['src', 'scripts', 'native/audio'])
    fs.cpSync(join(source, path), join(cwd, path), {recursive: true})
  const native = join(cwd, '.native')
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
  const files = () => fs.readdirSync(native).sort().map(file =>
    [file, fs.lstatSync(join(native, file)).ino, fs.readFileSync(join(native, file))])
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

test('the device probes build without versioned audio sources or a legacy directory', t => {
  const {root, env} = storageFixture(t)
  for (const name of ['build-core.sh', 'native/audio/audio-probe.c', 'native/macos/tty-probe.c']) {
    fs.mkdirSync(join(root, name, '..'), {recursive: true})
    fs.copyFileSync(join(source, name), join(root, name))
  }
  fs.mkdirSync(join(root, '.native'), {mode: 0o700})
  fs.writeFileSync(join(root, '.native/legacy'), 'blocked')
  execFileSync('sh', ['build-core.sh', '--audio-probe'], {cwd: root, env})
  assert.equal(fs.readFileSync(join(root, '.native/legacy'), 'utf8'), 'blocked')
  for (const name of ['audio-probe', 'tty-probe'])
    fs.accessSync(join(root, '.native', name), fs.constants.X_OK)
})

test('Windows audio pins and links only the declared sound API and endpoint', async () => {
  const {windowsAudioInputs} = await import('../../scripts/windows/audio.mjs')
  const files = windowsAudioInputs(inputs => {
    const {flags,link} = JSON.parse(inputs['audio.options'])
    assert.ok(link.includes('audio.def'))
    assert.doesNotMatch([...flags,...link].join(' '),/--export-all-symbols/)
    return inputDigest(inputs)
  })
  const names = files['sound.h'].toString().match(/\bsound_\w+(?=\()/g)
  const expected = [...names,'sound_endpoint'].sort()
  assert.equal(new Set(expected).size,31)
  assert.equal(files['audio.def'],['EXPORTS',...expected,''].join('\n'))
  assert.throws(() => windowsAudioInputs(inputs =>
    inputDigest({...inputs,'audio.def':inputs['audio.def']+'unexpected\n'})), /audio fingerprint/)
})

test('Windows shared mixer converts bounded offline stereo at the device boundary', async t => {
  const {root,env} = storageFixture(t)
  const {windowsAudioInputs} = await import('../../scripts/windows/audio.mjs')
  const files = windowsAudioInputs(inputDigest)
  for (const [name,data] of Object.entries(files)) fs.writeFileSync(join(root,name),data,{flag:'wx'})
  const harness = join(source,'tests/native/windows-audio-test.c')
  execFileSync('cc',['-std=c11','-O2','-Wall','-Wextra','-Werror','-I.',harness,'-lm','-o','check'],
    {cwd:root,env})
  execFileSync(join(root,'check'),[],{cwd:root,env,timeout:5000})
})

test('Windows audio requires the registered loader, ABI, digest, both bounds and exact probe reply', t => {
  const {root,env} = storageFixture(t)
  fs.mkdirSync(join(root,'systems'))
  fs.mkdirSync(join(root,'app'))
  for (const file of ['systems/audio.mjs','systems/audio-compat.mjs','app/probe.mjs'])
    fs.copyFileSync(join(source,'src',file),join(root,file))
  // Only this child sees simulated platform and registration modules. No
  // production loader accepts an injected path, registration or FFI handle.
  fs.writeFileSync(join(root,'systems/registry.mjs'),`
    import {windowsAudioBuild} from './audio-compat.mjs'
    export const v2Registry = {}
    export let windowsAudio = null
    export function install() { windowsAudio = {...windowsAudioBuild,probe:'sound_endpoint'} }
  `)
  fs.writeFileSync(join(root,'systems/adapter.mjs'),
    'export const bridgeEnvironment = null, checkedProbe = null, spawnWithBridge = null, windowsProbe = null')
  fs.writeFileSync(join(root,'systems/windows.mjs'),`
    export function checkedAudio() { return 'verified image' }
  `)
  execFileSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
    import assert from 'node:assert/strict'
    import {syncBuiltinESMExports} from 'node:module'
    import {resolve} from 'node:path'
    const ffi = process.getBuiltinModule('node:ffi')
    Object.defineProperty(process,'platform',{value:'win32'})
    const {windowsAudioBuild:build} = await import('./systems/audio-compat.mjs')
    const {install} = await import('./systems/registry.mjs')
    const {inspectAudio} = await import('./app/probe.mjs')
    let opens = 0, closes = 0, fault
    ffi.dlopen = (file, symbols) => {
      assert.equal(file,'verified image')
      assert.equal(symbols.sound_endpoint.return,'int32')
      ++opens
      return {lib:{close() { ++closes }},functions:{
        sound_build(dst) {
          dst.write(fault === 'digest' ? '0'.repeat(64) : build.inputs)
          dst[64] = 0
          return fault === 'abi' ? 4 : 3
        },
        sound_capacity: () => fault === 'frames' ? 8192 : 16384,
        sound_capacity_bytes: () => fault === 'bytes' ? 8192 : 65536
      }}
    }
    syncBuiltinESMExports()
    const omitted = await import('./systems/audio.mjs?omitted')
    assert.throws(omitted.loadCandidateAudio,{code:'ENOENT'})
    assert.deepEqual(await inspectAudio({run:assert.fail}),{status:'missing'})
    assert.equal(opens,0)
    install()
    const {loadCandidateAudio} = await import('./systems/audio.mjs')
    for (fault of ['abi','digest','frames','bytes']) assert.throws(loadCandidateAudio,/Incompatible/)
    fault = undefined
    loadCandidateAudio().lib.close()
    assert.equal(opens,5)
    assert.equal(closes,5)
    assert.deepEqual(await inspectAudio({audio:'decoy',run:assert.fail}),{status:'missing'})
    for (const [endpoint,status] of [[1,'available'],[0,'no-output'],[-1,'failed'],[2,'incompatible']]) {
      const result = await inspectAudio({run:async (command,args,timeout) => {
        assert.equal(command,process.execPath)
        assert.deepEqual(args,['--experimental-ffi','--no-global-search-paths',resolve('systems/audio.mjs'),'endpoint'])
        assert.equal(timeout,10000)
        return {status:'ok',output:JSON.stringify({...build,endpoint})}
      }})
      assert.deepEqual(result,{status})
    }
    const run = async () => ({status:'ok',output:JSON.stringify({...build,abi:2,endpoint:1})})
    assert.deepEqual(await inspectAudio({run}),{status:'incompatible'})
  `],{cwd:root,env,timeout:10000})
})

if (process.platform === 'win32') test('Windows registered audio checks the endpoint and binds offline in successive menu workers', async () => {
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {checksum} = await import('../../src/contracts/records.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,{...process.env,Audio:'1'},process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const image = join(stage,'images/audio.dll')
  const {audio} = JSON.parse(fs.readFileSync(join(stage,'registration.json')))
  assert.deepEqual(audio,{...expectedAudioBuild,digest:checksum(fs.readFileSync(image)),probe:'sound_endpoint'})
  console.log('Private audio SHA256',audio.digest)

  // Re-seal a disposable launcher around two test entries. Leave the actual
  // verification, binding, probe and registered images intact. The worker
  // uses the offline queue directly, without starting menu music or a device.
  fs.writeFileSync(join(stage,'src/app/menu-audio.mjs'),`
    import assert from 'node:assert/strict'
    import {parentPort} from 'node:worker_threads'
    const {verifiedGamepad} = await import('../systems/windows.mjs')
    assert.throws(verifiedGamepad,/gamepad role/)
    const {loadCandidateAudio} = await import('../systems/audio.mjs')
    const {functions:f,lib} = loadCandidateAudio()
    try {
      assert.equal(f.sound_start(1,48000,50,1),0)
      const data = Buffer.alloc(2400*4)
      data.writeInt16LE(4096)
      data.writeInt16LE(-2048,2)
      assert.equal(f.sound_submit(data,data.length),0)
      assert.equal(f.sound_read(data,1),1)
      assert.deepEqual([data.readInt16LE(),data.readInt16LE(2)],[1024,-512])
    } finally { f.sound_close(); lib.close() }
    parentPort.postMessage('offline')
  `)
  fs.writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import {once} from 'node:events'
    import {Worker} from 'node:worker_threads'
    import {inspectAudio} from './src/app/probe.mjs'
    const {checkedAudio,verifiedGamepad} = await import('./src/systems/windows.mjs')
    assert.equal(verifiedGamepad().tames_gamepad_abi(),1)
    assert.throws(checkedAudio,/audio role/)
    const {status} = await inspectAudio()
    if (process.argv[2] === 'tampered') assert.equal(status,'incompatible')
    else {
      assert.ok(['available','no-output'].includes(status),status)
      for (let i=0; i<2; i++) {
        const worker = new Worker(new URL('./src/app/menu-audio.mjs',import.meta.url),
          {workerData:{menuAudio:true,offline:true,measure:false}})
        const [[message],[code]] = await Promise.all([once(worker,'message'),once(worker,'exit')])
        assert.equal(message,'offline')
        assert.equal(code,0)
      }
    }
    console.log('Windows audio',status)
  `)
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && fs.statSync(join(stage,name)).isFile())
      files[id] = checksum(fs.readFileSync(join(stage,name)))
  }
  assert.equal(files['registration.json'],pin)
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  const run = (...args) => execFileSync(exe,args,{cwd,env,encoding:'utf8',timeout:20000,stdio:'pipe'})
  const result = run()
  assert.match(result,/Windows audio (available|no-output)/)
  console.log(result.trim())
  fs.appendFileSync(image,'changed')
  assert.match(run('tampered'),/Windows audio incompatible/)
})
