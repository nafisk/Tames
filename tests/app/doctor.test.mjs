import {test} from 'node:test'
import assert from 'node:assert/strict'
import {dirname,join} from 'node:path'
import {chmodSync, existsSync, readFileSync, symlinkSync, unlinkSync, writeFileSync} from 'node:fs'
import childProcess, {spawnSync} from 'node:child_process'
import {syncBuiltinESMExports} from 'node:module'
import {PassThrough} from 'node:stream'
import {runPlayerTrial} from '../../src/app/controller.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {bridgeFiles, checkedProbe, spawnWithBridge, stageBridge} from '../../src/systems/adapter.mjs'
import {createRegistry,nesTrial,systemDescriptor,v2Registry} from '../../src/systems/registry.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {doctor} from '../../src/app/doctor.mjs'
import {inspectCommand} from '../../src/app/inspection.mjs'
import {probeForeground} from '../../src/terminal/inspection.mjs'
import {capture, inspectBuild} from '../../src/app/probe.mjs'
import {expectedAudioBuild} from '../../src/systems/audio-compat.mjs'
import {candidateBuild as expectedBuild, gbBuild, sealSnapshot} from '../../src/systems/mgba/compat.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {savedMoment} from '../fixtures/records.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const ok = output => ({status: 'ok', output})
const healthy = system => ok(JSON.stringify(system === 'gba' ? expectedBuild : gbBuild))
const fake = (core, audio = 'available') => ({run: async (cmd, args) =>
  args.at(-1)?.endsWith('/systems/audio.mjs') ? ok(JSON.stringify(expectedAudioBuild)) :
  args.length ? typeof core === 'function' ? core(args.at(-1)) : ok(core) : ok(audio)})

test('Windows doctor keeps missing consoles, audio and unsafe storage independent', async t => {
  const f = storageFixture(t)
  const env = {TAMES_HOME:join(f.dir,'private-home')}
  t.mock.property(process,'platform','win32')
  const registry = createRegistry([v2Registry.resolve('gba'),{profile:nesTrial.profile,status:'disabled'}])
  const calls = []
  let result = healthy('gba')
  const probes = {run:async (_,args) => { calls.push(args.at(-1)); return result }}
  const check = async json => {
    const terminal = {graphics:'sixel',pixels:{width:800,height:480,raw:'SECRET'}}
    const {out,error} = await inspectCommand({kind:'doctor',json},{env,registry,probes,terminal})
    assert.equal(error,undefined)
    assert.doesNotMatch(out,/private-home|SECRET|\x1b|npm run core/)
    return json ? JSON.parse(out) : out
  }
  const text = await check(false)
  assert.match(text,/GBA build +Ready/)
  assert.match(text,/NES build +Missing .*Windows.*NES/)
  assert.match(text,/audio +missing .*Windows audio/)
  assert.match(text,/graphics +sixel/)
  result = {status:'missing',output:'SECRET'}
  const report = await check(true)
  assert.deepEqual(report.build,report.builds.gba)
  for (const system of ['gba','nes']) {
    assert.equal(report.builds[system].status,'missing')
    assert.match(report.builds[system].fix,/Windows/)
  }
  assert.equal(report.storage.status,'unavailable')
  assert.match(report.storage.fix,/NTFS/)
  assert.equal(report.audio.status,'missing')
  assert.equal(report.graphics.status,'untested')
  result = ok('SECRET\x1b[?1;4c')
  assert.match(await check(false),/GBA build +Incompatible .*Windows.*GBA/)
  result = {status:'timeout'}
  assert.match(await check(false),/GBA build +Incompatible .*timed out.*tames.exe doctor/)
  assert.deepEqual(calls,['gba','gba','gba','gba'])
  assert.deepEqual(f.snapshot(),[])
})

test('Windows doctor skips redirected streams and restores input after replies, timeout or failure', async t => {
  t.mock.property(process,'platform','win32')
  const modes = [], writes = []
  const input = Object.assign(new PassThrough(),{isTTY:true,setRawMode(raw) { this.isRaw = raw; modes.push(raw) }})
  const output = Object.assign(new PassThrough(),{isTTY:false})
  const probe = () => probeForeground({input,output})
  let reply
  output.on('data',bytes => { writes.push(bytes.toString()); reply?.() })
  assert.deepEqual(await probe(),{})
  output.isTTY = true
  input.isTTY = false
  assert.deepEqual(await probe(),{})
  assert.deepEqual(modes,[])
  assert.deepEqual(writes,[])
  input.isTTY = true
  reply = () => {
    input.write('SECRET\x1b[?3u\x1b[4;72')
    input.write('0;1280t\x1b[?1;4c\x1b[?1004;1$y')
  }
  const terminal = await probe()
  assert.equal(terminal.graphics,'sixel')
  assert.equal(terminal.releases,'supported')
  assert.equal(terminal.focus,'untested')
  assert.deepEqual(terminal.pixels,{width:1280,height:720})
  assert.doesNotMatch(JSON.stringify(terminal),/SECRET|\\u001b/)
  reply = undefined
  const timeout = await probe()
  for (const field of ['graphics','pixels','focus','releases']) assert.equal(timeout[field],'untested')
  output.write = () => { throw Error('closed') }
  assert.deepEqual(await probe(),{})
  assert.deepEqual(modes,[true,false,true,false,true,false])
  assert.equal(input.listenerCount('data'),0)
  assert.equal(input.readableFlowing,false)
  const query = '\x1b[>11u\x1b[?u\x1b[14t\x1b[<u\x1b[c'
  assert.deepEqual(writes,[query,query])
})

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

test('doctor reports disabled systems without probing and rejects bare build IDs', async t => {
  const f = storageFixture(t)
  const registry = createRegistry([{profile:v2Registry.profile('gba'),status:'disabled'},
    {system:'old',label:'Old',status:'retired'}])
  const calls = []
  const report = await doctor({registry,root:f.dir,liveAudio:{status:'available'},
    probes:fake(system => { calls.push(system); return healthy(system) })})
  assert.deepEqual(report.builds,{gba:{status:'unavailable'}})
  assert.deepEqual(calls,[])
  assert.throws(() => checkedProbe('gba',JSON.stringify(v2Registry.resolve('gba').defaultBuildId)))
  assert.deepEqual(f.snapshot(),[])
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

test('a shared libretro host requires two distinct pins and a local registration', () => {
  const options = {mode:'fixed'}
  const build = {...expectedBuild,abi:1,adapter:'fixture',options:checksum(JSON.stringify(options))}
  const profile = id => systemProfile({...v2Registry.profile('gba'),id})
  const libretro = {platform:'darwin',arch:'arm64',library:'Fixture',version:'1',options,
    core:'first.dylib',coreDigest:checksum('first'),hostDigest:checksum('host')}
  const entry = {profile:profile('first'),factory:'libretro',bridge:'libretro-host.dylib',builds:[build],libretro}
  for (const change of [{hostDigest:undefined},{coreDigest:undefined},{coreDigest:libretro.hostDigest},
    {core:entry.bridge},{core:'../first.dylib'},{options:{mode:'other'}},{arch:'x64'},{path:'other'}])
    assert.throws(() => systemDescriptor({...entry,libretro:{...libretro,...change}}))
  assert.throws(() => systemDescriptor({...entry,libretro:undefined}))
  const second = {...entry,profile:profile('second'),builds:[{...build,revision:'second'}],
    libretro:{...libretro,core:'second.dylib',coreDigest:checksum('second')}}
  const local = createRegistry([entry,second])
  assert.deepEqual(local.ids,['first','second'])
  assert.throws(() => createRegistry([entry,{...second,libretro}]),/Conflicting/)
  assert.throws(() => createRegistry([entry,{...second,libretro:{...second.libretro,hostDigest:checksum('other')}}]),
    /Conflicting/)
  options.mode = 'changed'
  assert.equal(local.resolve('first').libretro.options.mode,'fixed')
  const injected = bridgeFiles(entry => entry)
  for (const id of local.ids) {
    assert.throws(() => stageBridge(local.resolve(id)),/Unsupported native/)
    assert.throws(() => injected.stageBridge(local.resolve(id)),/Unsupported native/)
  }
})

test('a probe requires one complete reply and clean exit',async () => {
  const reply = JSON.stringify(expectedBuild)
  for (const output of ['',reply+reply,reply+'\n'+reply])
    assert.equal((await inspectBuild({run:async () => ok(output)})).status,'incompatible')
  const run = () => capture(process.execPath,['-e','process.stdout.write('+JSON.stringify(reply)+'); process.exitCode=1'])
  assert.equal((await inspectBuild({run})).status,'failed')
})

test('the child rejects a swapped inode or mismatched digest before any native open',() => {
  const hook = `
    import {syncBuiltinESMExports} from 'node:module'
    process.getBuiltinModule('node:ffi').dlopen = () => process.exit(90)
    syncBuiltinESMExports()
  `
  const args = ['--experimental-ffi','--import=data:text/javascript,'+encodeURIComponent(hook),
    join(import.meta.dirname,'../../src/app/probe.mjs'),'gba']
  const descriptor = v2Registry.resolve('gba')
  for (const change of ['control','replace','digest','missing']) {
    const stage = stageBridge(descriptor)
    try {
      const env = {TAMES_CORE_STAMP:stage.stamp}
      if (change === 'replace') {
        const bytes = readFileSync(stage.path)
        unlinkSync(stage.path)
        writeFileSync(stage.path,bytes,{flag:'wx',mode:0o400})
      }
      if (change === 'digest') env.TAMES_CORE_STAMP = stage.stamp.slice(0,-64)+'0'.repeat(64)
      if (change === 'missing') delete env.TAMES_CORE_STAMP
      const result = spawnSync(process.execPath,args,{argv0:'tames-core-probe',env,timeout:4000})
      assert.ifError(result.error)
      assert.equal(result.status,change === 'control' ? 90 : 3,change)
      assert.equal(result.stdout.length,0)
    } finally { stage.close() }
    assert.equal(existsSync(dirname(stage.path)),false)
  }
  let dir
  assert.throws(() => spawnWithBridge(descriptor,stage => {
    dir = dirname(stage.path)
    throw Error('failed spawn')
  }),/failed spawn/)
  assert.equal(existsSync(dir),false)
})

test('aborting a trial removes the only native file granted to its child',async t => {
  const {fork} = childProcess
  let file
  const stub = t.mock.method(childProcess,'fork',(entry,args,options) => {
    const reads = options.execArgv.filter(arg => arg.startsWith('--allow-fs-read='))
    assert.ok(reads.every(arg => arg.endsWith('.mjs') || arg.endsWith('.dylib')))
    assert.ok(!reads.some(arg => /libretro|frame\.mjs/.test(arg)))
    const bridges = reads.filter(arg => arg.endsWith('.dylib'))
    assert.equal(bridges.length,1)
    file = bridges[0].slice('--allow-fs-read='.length)
    assert.ok(existsSync(file))
    return fork(entry,args,options)
  })
  syncBuiltinESMExports()
  try {
    const rom = testRom()
    const {identity,game} = v2Registry.prepareBoundary({system:'gba',rom})
    const stop = new AbortController()
    const ticket = {identity,session:'doctor',branch:0,revision:0,operation:'abort',kind:'source'}
    const input = sealSnapshot({...savedMoment(expectedBuild,1),game})
    const pending = runPlayerTrial({ticket,rom,input},stop.signal)
    stop.abort()
    await assert.rejects(pending,{code:'ETRIAL'})
    assert.equal(existsSync(dirname(file)),false)
  } finally {
    stub.mock.restore()
    syncBuiltinESMExports()
  }
})
