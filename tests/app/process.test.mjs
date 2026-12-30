import {memoryPaint, presentToMemory, terminalEnvironment} from '../fixtures/presentation.mjs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {fork, spawnSync} from 'node:child_process'
import {EventEmitter, once} from 'node:events'
import {setTimeout as delay} from 'node:timers/promises'
import {prepareBoundary as legacyBoundary} from '../fixtures/mgba.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {matchesReply, openView, claimKeyboard, runnerFactory} from '../../src/app/controller.mjs'
import fs, {closeSync, openSync, readFileSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {PassThrough} from 'node:stream'
import {storageFixture} from '../fixtures/storage.mjs'
import {keypadRom, keypadLog} from '../fixtures/keypad.mjs'
import {simulated, testRegistry, savingRegistry} from '../fixtures/console.mjs'
import {testRunner} from '../fixtures/runner.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {prepareBoundary} from '../../src/systems/registry.mjs'
import {supervise} from '../../src/app/supervisor.mjs'
import {receiveTrial} from '../../src/runtime/trial.mjs'
import {stallSource} from '../fixtures/windows-stall.mjs'

async function play(t, root, settings = {}, open = openRunner) {
  const client = await open({root, rom: keypadRom(), scripted: true, audioSink: 'silent', ...settings})
  t.after(() => client.disconnect())
  return client
}

test('the controller loads without FFI and never imports the native adapter', () => {
  const check = spawnSync(process.execPath, ['--input-type=module', '-e',
    `
    import {registerHooks} from 'node:module'
    import assert from 'node:assert/strict'
    const seen = new Set()
    registerHooks({resolve(specifier, context, next) {
      const result = next(specifier, context)
      seen.add(result.url)
      return result
    }})
    await import('../../src/app/controller.mjs')
    assert.ok(seen.has(new URL('../../src/app/controller.mjs',import.meta.url).href))
    assert.ok(!seen.has('node:ffi'))
    assert.ok(!seen.has(new URL('../../src/systems/mgba/load.mjs', import.meta.url).href))
  `], {encoding: 'utf8', cwd: new URL('.', import.meta.url)})
  assert.equal(check.status, 0, check.stderr)
})

test('a writer cannot be started as a public command or selected by file path', t => {
  const {root, env, snapshot} = storageFixture(t)
  const entry = fileURLToPath(new URL('../../src/app/app.mjs', import.meta.url))
  const child = fileURLToPath(new URL('../../src/runtime/child.mjs', import.meta.url))
  const runner = fileURLToPath(new URL('../../src/runtime/runner-entry.mjs', import.meta.url))
  for (const args of [[entry, 'runner', 'id', 'branch'], [entry, 'reconcile'], [entry, 'recovery'],
    [entry, child], [child, 'runner', 'id', 'branch'], [runner, 'runner', 'id', 'branch']]) {
    const result = spawnSync(process.execPath, ['--experimental-ffi', ...args], {cwd:root, env})
    assert.ifError(result.error)
    assert.equal(result.status, 1)
    assert.match(result.stderr.toString(), /Private (game|player) channel required/)
    assert.deepEqual(snapshot(), [])
  }
})

test('private game process owns the lock and samples real game inputs while running', {timeout: 8000}, async t => {
  const {dir} = storageFixture(t)
  const {ready, pid, request, close} = await play(t, dir)
  assert.notEqual(pid, process.pid)
  assert.deepEqual(ready.status.reasons, ['present'])
  assert.equal(ready.info.system, 'gba')
  assert.throws(() => lockGame(ready.game, dir), {code: 'EBUSY'})
  await assert.rejects(openRunner({root: dir, rom: keypadRom()}), {code: 'EBUSY', type: 'failure'})
  await presentToMemory({request,ready})
  const start = await request('advance', {}, 40)
  assert.equal(start.status.frameNumber, 3)
  const i = keypadLog((await request('memory')).result).count
  await Promise.all([request('key', {action: 'l', down: true}, 41),
    request('key', {action: 'l', down: false}, 46)])
  const stepped = await request('advance', {}, 80)
  assert.equal(stepped.result.frame.pixels.length, 240 * 160)
  assert.deepEqual(keypadLog((await request('memory')).result).samples.slice(i), [512, 0])
  const menu = await request('event', {type: 'menu'})
  assert.equal((await request('advance', {}, 700)).status.frameNumber, menu.status.frameNumber)
  await assert.rejects(request('key', {}, 100), /monotonic/)
  await assert.rejects(request('unknown'), {type: 'failure', action: 'unknown'})
  assert.equal((await close()).code, 0)
  await close()
  await assert.rejects(request('status'), /closed/)
  const second = await play(t, dir)
  assert.equal(matchesReply(second.ready, ready), false)
  assert.equal(matchesReply(second.ready, {...second.ready, branch: ready.branch}), false)
  assert.equal(matchesReply(second.ready, {...second.ready, sequence: 10}), false)
  assert.equal(matchesReply(second.ready, second.ready), true)
})

test('a duplicate operation and stale session or branch never mutate game state', async t => {
  const {dir} = storageFixture(t)
  const child = fork(new URL('../fixtures/legacy-runner.mjs', import.meta.url), ['runner', 'session', 'branch'],
    {serialization: 'advanced', stdio: ['ignore', 'ignore', 'ignore', 'ipc']})
  const watchdog = setTimeout(() => child.kill('SIGKILL'), 5000).unref()
  child.once('exit', () => clearTimeout(watchdog))
  const exit = once(child, 'exit')
  t.after(async () => { if (child.connected) child.disconnect(); await exit })
  const send = (sequence, action, data, fields) =>
    child.send({session: 'session', branch: 'branch', at: 0, sequence, action, data, ...fields})
  const replies = []
  child.on('message', msg => replies.push(msg))
  const result = once(child, 'message')
  const rom = keypadRom(), system = 'gba'
  const {identity} = legacyBoundary({system, rom})
  send(1, 'open', {origin: 0, purpose: 'play', rom:new Uint8Array(rom), root: dir, scripted: true, system, identity})
  const [ready] = await result
  assert.equal(ready.type, 'ready')
  assert.deepEqual(ready.identity, identity)
  const done = once(child, 'message')
  send(1, 'event', {type: 'presented'})
  send(2, 'event', {type: 'menu'}, {session: 'previous'})
  send(2, 'event', {type: 'blur'}, {branch: 'previous'})
  send(3, 'event', {type: 'presented'})
  send(2, 'status', {})
  assert.deepEqual((await done)[0].status.reasons, ['present'])
  assert.deepEqual(replies.map(r => r.action), ['open', 'status'])
  child.disconnect()
  assert.deepEqual(await exit, [0, null])
})

test('a lost parent channel stops the real-time runner and releases ownership', {timeout: 5000}, async t => {
  const {dir} = storageFixture(t)
  const client = await play(t, dir, {scripted: false})
  await presentToMemory(client)
  await assert.rejects(client.request('advance'), {type: 'failure'})
  const deadline = performance.now() + 2000
  while ((await client.request('status')).status.frameNumber === 0) {
    assert.ok(performance.now() < deadline, 'Real-time runner did not advance')
    await delay(10)
  }
  const paused = await client.request('event', {type: 'menu'})
  assert.ok(paused.status.frameNumber > 0)
  await delay(50)
  assert.equal((await client.request('status')).status.frameNumber, paused.status.frameNumber)
  const then = performance.now()
  assert.deepEqual(await client.disconnect(), {code: 0, signal: null})
  assert.ok(performance.now() - then < 2000)
  lockGame(client.ready.game, dir).close()
})

test('scripted recovery can use a test-only console without a native core', async t => {
  const {dir} = storageFixture(t)
  const {request, ready} = await play(t, dir, {system: 'simulated', purpose: 'recovery',
    rom: simulated.probe('fixture.sim').rom}, testRunner)
  assert.equal(ready.info.snapshots, false)
  await presentToMemory({request,ready})
  assert.equal((await request('advance', {}, 30)).status.frameNumber, 2)
  assert.equal((await request('key', {action: 'jump', down: true})).result, 'consumed')
  const step = await request('advance', {}, 70)
  assert.equal(step.status.frameNumber, 4)
  assert.equal(step.result.frame.buttons, 0)
  assert.equal(step.result.stats.serializationAttempts, 0)
})

test('host mute, zero-frame speed taps, focus and detach invalidate old stereo', async t => {
  const {dir} = storageFixture(t)
  const {request,ready} = await play(t, dir, {audioSink: 'offline', preferences: {volume: 70, muteFastForward: true}})
  const key = (action, at, down = true, repeated = false) => request('key', {action, down, repeated}, at)
  await presentToMemory({request,ready})
  const start = await request('advance', {}, 40)
  assert.ok(start.audio.metrics.depth > 0)
  assert.equal(start.audio.effectiveVolume, 70)
  await key('fastForward', 41)
  await key('fastForward', 42, false)
  const tap = await request('advance', {}, 42)
  assert.equal(tap.status.frameNumber, start.status.frameNumber)
  assert.equal(tap.audio.stream, start.audio.stream + 2)
  assert.equal(tap.audio.metrics.depth, 0)
  await key('fastForward', 43)
  const fast = await request('advance', {}, 100)
  assert.equal(fast.status.speed, 4)
  assert.equal(fast.audio.metrics.depth, 0)
  await key('fastForward', 101, false)
  assert.ok((await request('advance', {}, 140)).audio.metrics.depth > 0)
  assert.equal((await key('mute', 141)).audio.effectiveVolume, 0)
  assert.equal((await key('mute', 142, true, true)).audio.effectiveVolume, 0)
  assert.equal((await key('mute', 143)).audio.effectiveVolume, 70)
  assert.equal((await key('quieter', 144)).audio.volume, 60)
  assert.equal((await request('event', {type: 'blur'})).audio.running, false)
  await request('event', {type: 'focus'})
  assert.equal((await key('mute', 150)).result, 'consumed')
  assert.equal((await request('advance', {}, 190)).audio.effectiveVolume, 60)
  assert.equal((await key('detach', 191)).audio.metrics.depth, 0)
})

test('scripted play checkpoints at five active seconds, on blur and at clean close', async t => {
  const {dir} = storageFixture(t)
  const first = await play(t, dir)
  await presentToMemory(first)
  await first.request('key', {action: 'fastForward', down: true})
  for (let n = 1; n <= 5; ++n) {
    const report = await first.request('advance', {}, n * 1000)
    assert.equal(report.saves.sequence, n === 5 ? 1 : 0)
    assert.equal(report.status.activeMs, n * 1000)
  }
  const blur = await first.request('event', {type: 'blur'})
  assert.equal(blur.saves.sequence, 2)
  await first.request('event', {type: 'blur'})
  assert.equal((await first.request('advance', {}, 9000)).saves.sequence, 2)
  await first.request('event', {type: 'focus'})
  await first.request('key', {action: 'a', down: true})
  const last = await first.request('advance', {}, 9200)
  assert.equal(last.status.activeMs, 5200)
  const bytes = (await first.request('memory')).result
  assert.equal((await first.close()).code, 0)
  const second = await play(t, dir)
  assert.equal(second.ready.resumed, true)
  assert.equal(second.ready.status.frameNumber, last.status.frameNumber)
  assert.equal(second.ready.status.activeMs, last.status.activeMs)
  assert.equal(second.ready.status.speed, 1)
  assert.deepEqual((await second.request('memory')).result, bytes)
  assert.deepEqual((await second.request('advance', {}, 10)).result.frame.pixels, last.result.frame.pixels)
  await second.close()
})

test('keyboard ownership rejects competing readers and a silent raw mode failure', () => {
  const modes = []
  const input = Object.assign(new PassThrough(), {isTTY:true, isRaw:false,
    setRawMode(mode) { modes.push(mode) }})
  for (const event of ['readable', 'data']) {
    input.on(event, assert.fail)
    assert.throws(() => claimKeyboard(input, assert.fail), /already in use/)
    input.off(event, assert.fail)
  }
  assert.throws(() => claimKeyboard(input, assert.fail), /raw input/)
  assert.deepEqual(modes, [true, false])
  assert.equal(input.listenerCount('data'), 0)
  input.rawMode = 'io'
  input.isRaw = true
  input.setRawMode = mode => { modes.push(mode); input.isRaw = !!mode }
  const release = claimKeyboard(input, assert.fail)
  assert.equal(input.listenerCount('data'), 1)
  release()
  assert.deepEqual(modes, [true, false, true, 'io'])
})

test('a stopped OpenTUI child cannot block controller input or a real GBA tap', {timeout: 12000}, async t => {
  terminalEnvironment(t)
  const {root, dir} = storageFixture(t)
  const runner = await play(t, dir)
  const output = join(root, 'screen')
  const fd = openSync(output, 'w')
  const view = await openView({fd, width: 90, height: 27})
  closeSync(fd)
  t.after(() => view.disconnect())
  assert.equal(view.ready.direct, true)
  assert.equal(view.ready.physicalInput, false)
  assert.equal(view.ready.controlled, true)
  assert.equal(view.ready.columns, 90)
  assert.ok(view.ready.capacity > 0)
  assert.notEqual(view.pid, runner.pid)
  await presentToMemory(runner)
  await runner.request('advance', {}, 40)
  const start = keypadLog((await runner.request('memory')).result).count
  const input = new PassThrough()
  const modes = [], sent = []
  input.isTTY = true
  input.setRawMode = value => { modes.push(value); input.isRaw = value }
  const restore = claimKeyboard(input, bytes => {
    sent.push(runner.request('key', {action: 'l', down: bytes[0] === 1}, bytes[0] === 1 ? 41 : 46))
  })
  assert.throws(() => claimKeyboard(input, () => {}), /already in use/)
  assert.equal(input.listenerCount('data'), 1)
  const parentWrites = t.mock.method(process.stdout, 'write')
  let acknowledged = false, paint
  process.kill(view.pid, 'SIGSTOP')
  try {
    paint = view.request('text', 'screen054').then(() => { acknowledged = true })
    input.write(Buffer.from([1]))
    input.write(Buffer.from([0]))
    await Promise.all(sent)
    await runner.request('advance', {}, 80)
    const samples = keypadLog((await runner.request('memory')).result).samples
    assert.deepEqual(samples.slice(start), [512, 0])
    assert.equal(acknowledged, false)
  } finally {
    process.kill(view.pid, 'SIGCONT')
    restore()
    restore()
  }
  assert.deepEqual(modes, [true, false])
  assert.equal(input.listenerCount('data'), 0)
  await paint
  const info = await view.request('reply', Buffer.from('\x1b[4;432;720t'))
  assert.deepEqual(info.pixels, {width: 720, height: 432})
  await assert.rejects(view.request('reply', Buffer.from('D')))
  await view.request('control', Buffer.from('\x1b[?1004$p'))
  assert.equal((await view.close()).code, 0)
  assert.equal(parentWrites.mock.callCount(), 0)
  parentWrites.mock.restore()
  const bytes = readFileSync(output, 'utf8')
  assert.match(bytes, /screen054/)
  assert.ok(bytes.lastIndexOf('\x1b[?1004$p') > bytes.indexOf('screen054'))
  assert.ok(bytes.includes('\x1b[?1049h') && bytes.includes('\x1b[?1049l'))
  await runner.close()
})

test('only a test host can select its runner, never CLI or settings', async () => {
  const {parseCommand} = await import('../../src/app/cli.mjs')
  const {validateSettings} = await import('../../src/data/settings.mjs')
  for (const field of ['runner','system','openRunner','module']) {
    assert.throws(() => parseCommand(['--'+field,simulated.id]), {code:'EUSAGE'})
    assert.throws(() => validateSettings({[field]:simulated.id}), {field})
  }
  assert.throws(() => parseCommand(['fixture.sim']), {code:'EUSAGE'})
})

test('a runner refuses changed ROM and build identities and injected paths before any save', async t => {
  const {dir, snapshot, env} = storageFixture(t)
  const rom = keypadRom(), system = 'gba'
  const {identity} = legacyBoundary({rom, system})
  const options = {rom, system, identity, root:dir, scripted:true}
  const fake = simulated.probe('fixture.sim').rom
  const forged = testRegistry.prepareBoundary({system:simulated.id,rom:fake})
  const entry = fileURLToPath(new URL('../fixtures/runner-entry.mjs', import.meta.url))
  const before = snapshot()
  for (const change of [
    {system:simulated.id,rom:fake,identity:forged.identity},
    {system:simulated.id,rom:fake,identity:forged.identity,scripted:false},
    {openRunner:entry},
    {identity:{...identity, digest:'0'.repeat(64)}},
    {identity:{...identity, buildId:'0'.repeat(64)}},
    {system:'unknown'},
    {identity:{...identity, bridge:'../bridge.dylib'}},
    {module:'../untrusted.mjs'},
    {route:{bridge:'../untrusted.dylib'}}
  ]) {
    await assert.rejects(openRunner({...options, ...change}))
    const child = fork(new URL('../fixtures/legacy-runner.mjs', import.meta.url), ['runner', 'session', 'branch'],
      {serialization:'advanced', stdio:['ignore', 'ignore', 'ignore', 'ipc'],
        env:{...env,TAMES_RUNNER:entry,TAMES_SYSTEM:simulated.id}})
    const exit = once(child, 'exit')
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000).unref()
    try {
      const result = once(child, 'message')
      child.send({session:'session', branch:'branch', action:'open', sequence:1, at:0,
        data:{...options, ...change, purpose:'play', origin:0}})
      const [reply] = await Promise.race([result, exit.then(() => { throw Error('Missing rejection.') })])
      assert.equal(reply.type, 'failure')
      assert.deepEqual(await exit, [1, null])
    } finally {
      clearTimeout(timeout)
      if (child.connected) child.disconnect()
      await exit
    }
    assert.deepEqual(snapshot(), before)
  }
})

test('the save worker checks a launch identity before claiming any files', async t => {
  const {Worker} = await import('node:worker_threads')
  const {dir, snapshot} = storageFixture(t)
  const {game,identity,descriptor} = prepareBoundary({system:'gba',rom:keypadRom()})
  const before = snapshot()
  const request = {game,identity,root:dir,build:descriptor.defaultBuild,session:'worker'}
  const {testRom} = await import('../../src/diagnostics/test-rom.mjs')
  const {writeFileSync} = await import('node:fs')
  const path = join(dir,'..','different.gba')
  writeFileSync(path,testRom())
  const wrong = {...request.build,abi:request.build.abi+1}
  const {fingerprintId} = await import('../../src/contracts/records.mjs')
  for (const change of [
    {identity:{...identity,digest:'0'.repeat(64)}},
    {build:wrong},
    {build:wrong,identity:{...identity,buildId:fingerprintId(wrong)}},
    {bridge:'../alternate.dylib'},
    {module:'../untrusted.mjs'},
    {route:{demo:true}},
    {route:{module:'../another.mjs',demo:true}},
    {standby:true,route:{path}},
    {game:{...game,system:'other'},identity:{...identity,system:'other'}},
    {identity:{...identity,module:'../another.mjs'}}
  ]) {
    const worker = new Worker(new URL('../../src/data/worker-entry.mjs',import.meta.url),
      {workerData:{...request,...change}})
    try {
      const [reply] = await once(worker,'message')
      assert.ok(reply.error)
      assert.deepEqual(snapshot(),before)
    } finally { await worker.terminate() }
  }
})

test('the save worker refuses a foreign capture before changing the active history', async t => {
  const {Worker} = await import('node:worker_threads')
  const {dir, snapshot} = storageFixture(t)
  const {game,identity,descriptor} = prepareBoundary({system:'gba',rom:keypadRom()})
  const build = descriptor.defaultBuild
  const worker = new Worker(new URL('../../src/data/worker-entry.mjs',import.meta.url),
    {workerData:{game,identity,root:dir,build,session:'writer'}})
  try {
    const [{ready,status}] = await once(worker,'message')
    assert.equal(ready,true)
    const before = snapshot()
    let id=0
    for (const bad of [{game,build:{...build,abi:build.abi+1}}, {game:{...game,digest:'0'.repeat(64)},build}]) {
      for (const op of ['submit','slots','copy']) {
        const response = once(worker,'message')
        worker.postMessage({id:++id,op,request:{...status,kind:'manual',sequence:1,action:'save',snapshot:bad}})
        const [reply] = await response
        assert.equal(reply.error,bad.game===game?'EINCOMPATIBLE':'EIDENTITY')
        assert.equal(reply.status.failed,false)
        assert.deepEqual(snapshot(),before)
      }
    }
  } finally { await worker.terminate() }
})

test('recovery refuses an unknown game or a changed identity before performing an action', async t => {
  const {recoveryOwner} = await import('../../src/app/recovery.mjs')
  const {dir,snapshot} = storageFixture(t)
  const {identity,game} = prepareBoundary({system:'gba',rom:keypadRom()})
  const before = snapshot()
  assert.throws(()=>recoveryOwner(dir,{game:{...game,system:'other'}}),{code:'EUNSUPPORTED'})
  const child = fork(new URL('../../src/app/app.mjs',import.meta.url),['recovery'],
    {serialization:'advanced',stdio:['ignore','ignore','ignore','ipc']})
  const exit = once(child,'exit')
  const timer = setTimeout(()=>child.kill('SIGKILL'),5000).unref()
  let sequence = 0
  async function send(op,id) {
    const next = once(child,'message')
    child.send({op,session:'recovery',branch:'initial',sequence:++sequence,data:{root:dir,inspectOnly:true},identity:id})
    const [reply] = await Promise.race([next,exit.then(()=>{throw Error('No recovery reply.')})])
    return reply
  }
  try {
    assert.equal((await send('open',{...identity,system:'other'})).error.code,'EUNSUPPORTED')
    assert.deepEqual(snapshot(),before)
    assert.deepEqual((await send('open',identity)).identity,identity)
    const held = snapshot()
    assert.equal((await send('cancel',{...identity,digest:'0'.repeat(64)})).error.code,'EIDENTITY')
    assert.deepEqual(snapshot(),held)
    assert.deepEqual((await send('cancel',identity)).identity,identity)
  } finally {
    clearTimeout(timer)
    if (child.connected) child.disconnect()
    await exit
  }
})

test('Windows launcher pins the runtime tree and preserves the previous layout', async () => {
  const {launcherSource,bootstrapHeader} = await import('../../scripts/inputs.mjs')
  const {layoutAt} = await import('../../scripts/verify-layout.mjs')
  const file = 'native/windows/launcher.c'
  assert.deepEqual(layoutAt(253).added,[...layoutAt(252).added,file])
  assert.deepEqual(launcherSource(),readFileSync(file))
  const digest = 'a'.repeat(64)
  const files = {'node.exe':digest,'terminal.mjs':digest,'registration.json':digest,
    'src/systems/registry.mjs':digest,'node_modules/@opentui/core/package.json':digest,'inputs/archive':digest}
  const header = bootstrapHeader(files)
  assert.match(header,/^\{L"",NULL,8\},/)
  for (const name of Object.keys(files).slice(0,-1))
    assert.ok(header.includes('L'+JSON.stringify('\\'+name.replaceAll('/','\\'))+',"'+digest+'"'))
  assert.doesNotMatch(header,/archive|tames\.exe/)
  assert.throws(() => bootstrapHeader({'node.exe':'wrong'}),/bootstrap/)
})

test('Windows terminal dispatches in process and keeps inspection outside the controller', t => {
  const {root,env} = storageFixture(t)
  const entry = fileURLToPath(new URL('../../terminal.mjs',import.meta.url))
  const preload = join(root,'windows.mjs')
  writeFileSync(preload, `
    import {registerHooks} from 'node:module'
    Object.defineProperty(process,'platform',{value:'win32'})
    process.stdin.isTTY = process.stdout.isTTY = true
    registerHooks({load(url,context,next) {
      if (url.endsWith('/src/app/app.mjs')) return {shortCircuit:true,format:'module',
        source:'export function runController(argv) { console.log(JSON.stringify(argv)) }'}
      if (url.endsWith('/src/app/inspection.mjs')) return {shortCircuit:true,format:'module',
        source:'export function inspectCommand(req) { return {out:req.kind} }'}
      if (url.endsWith('/src/terminal/inspection.mjs')) throw Error('Unix terminal probe')
      return next(url,context)
    }})
  `)
  for (const [args,expected] of [
    [['--menu'],JSON.stringify([entry,'--menu'])], [['doctor'],'doctor'],
    [['list','--json'],'list'], [['config','show'],'config']
  ]) {
    const result = spawnSync(process.execPath,['--import',preload,entry,...args],{env,encoding:'utf8',timeout:5000})
    assert.equal(result.status,0,result.stderr)
    assert.equal(result.stdout.trim(),expected)
  }
})

if (process.platform === 'win32') test('Windows launcher contains a private console tree and rejects tampering', async () => {
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const {bootstrapHeader,launcherFlags,launcherSource,stageWindows,verifyWindowsStage} =
    await import('../../scripts/inputs.mjs')
  const {checksum} = await import('../../src/contracts/records.mjs')
  const {execFileSync} = await import('node:child_process')
  const pin = stageWindows(stage,process.env,process.execPath)
  const exe = join(stage,'tames.exe'), cwd = join(stage,'inputs')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const launch = (...args) => spawnSync(exe,args,{cwd,encoding:'utf8',timeout:15000,
    env:{...env,NODE_OPTIONS:'--require=absent',NODE_PATH:cwd,OPENTUI_LIB_PATH:'bad',OTUI_ASSET_ROOT:cwd}})
  const hash = checksum(readFileSync(exe))
  console.log('Private launcher SHA256',hash)
  assert.throws(() => verifyWindowsStage(stage,pin,'0'.repeat(64)),/launcher/)
  verifyWindowsStage(stage,pin,hash)
  const help = launch('--help')
  assert.equal(help.status,0,help.stderr)
  assert.match(help.stdout,/Tames/)
  assert.doesNotMatch(help.stdout,/\x1b/)
  const path = 'C:\\A game & games\\雪.gba'
  const game = launch('--',path)
  assert.equal(game.status,1,game.stderr)
  assert.match(game.stderr,/No consoles are enabled in this build|Start Tames in Windows Terminal/)
  for (const file of ['terminal.mjs','src/app/cli.mjs','src/systems/registry.mjs','registration.json',
    'node_modules/@opentui/core/package.json','node.exe']) {
    const target = join(stage,file)
    const bytes = readFileSync(target)
    fs.appendFileSync(target,' ')
    const result = launch('--help')
    assert.equal(result.status,125,file+' '+result.stderr)
    assert.match(result.stderr,/bootstrap verification/)
    fs.writeFileSync(target,bytes)
  }

  // Fixture-only re-link. Keep the real terminal, controller and native
  // admission on the console path. Replace gameplay before any library use.
  function compile(...args) {
    execFileSync(join(bin,'gcc.exe'),args,{cwd,timeout:30000,
      env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  }
  const terminal = join(stage,'terminal.mjs')
  fs.writeFileSync(terminal,`
    import {writeFileSync} from 'node:fs'
    writeFileSync('inputs/entered','yes')
    if (!process.stdin.isTTY) {
      writeFileSync(1,JSON.stringify({argv:process.argv.slice(2),cwd:process.cwd(),env:process.env}))
      process.exit(37)
    }
  `+readFileSync(terminal,'utf8').replace(/^#!.*\n/,''))
  fs.writeFileSync(join(stage,'src/app/application.mjs'),`
    import {spawn} from 'node:child_process'
    import {EventEmitter, once} from 'node:events'
    import {writeFileSync,renameSync} from 'node:fs'
    export async function runApplicationV2(request) {
      if (request.kind !== 'home') throw Error('Expected menu.')
      const stop = once(process,'SIGINT')
      const child = spawn(process.execPath,['-e',
        "process.on('SIGINT',()=>{});process.stdout.write('ready');setInterval(()=>{},1000)"],
        {stdio:['ignore','pipe','ignore']})
      await once(child.stdout,'data')
      writeFileSync('inputs/pending',process.pid+' '+child.pid)
      renameSync('inputs/pending','inputs/ready')
      await stop
      process.exit(23)
    }
  `)
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && fs.statSync(join(stage,name)).isFile())
      files[id] = checksum(readFileSync(join(stage,name)))
  }
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files))
  function link(source) {
    fs.writeFileSync(join(cwd,'launcher.c'),source)
    compile(...launcherFlags)
    fs.copyFileSync(join(cwd,'tames.exe'),exe)
  }
  const source = launcherSource().toString()
  link(source.replace('&job, sizeof job','&cancel, sizeof job'))
  const denied = launch('--help')
  assert.equal(denied.status,125,denied.stderr)
  assert.match(denied.stderr,/contained Windows controller/)
  assert.ok(!fs.existsSync(join(cwd,'entered')))
  link(source)
  const args = [path,'','--require','one "quote"','ends in \\','a\\\\"b','%PATH%','$(echo no)']
  const result = launch(...args)
  assert.equal(result.status,37,result.stderr)
  const report = JSON.parse(result.stdout)
  assert.deepEqual(report.argv,args)
  assert.equal(report.cwd,stage)
  for (const key of ['NODE_OPTIONS','NODE_PATH','OPENTUI_LIB_PATH','OTUI_ASSET_ROOT'])
    assert.equal(report.env[key],undefined)
  assert.equal(report.env.PATH.toLowerCase(),env.PATH.toLowerCase())

  fs.writeFileSync(join(cwd,'console.c'),consoleFixture)
  compile('-std=c11','-m64','-O2','-Wall','-Wextra','-Werror','-static-libgcc','console.c','-o','console.exe')
  for (const mode of ['cancel','kill']) {
    const run = spawnSync(join(cwd,'console.exe'),[mode],{cwd,env,timeout:25000,encoding:'utf8'})
    assert.equal(run.status,0,mode+' console check '+run.status+' '+(run.error ?? run.stderr))
  }
})

// The harness gets a new console even when the QA agent has no console.
// Only the four known fixture processes may receive its Ctrl+C.
const consoleFixture = String.raw`
#include <windows.h>
#include <stdio.h>
#include <string.h>

static BOOL WINAPI consume(DWORD type) { return type == CTRL_C_EVENT; }

int main(int argc, char **argv) {
  FreeConsole();
  DWORD members[4];
  if (argc != 2 || !AllocConsole() || GetConsoleProcessList(members,4) != 1 ||
      members[0] != GetCurrentProcessId() || !SetConsoleCtrlHandler(consume, TRUE)) return 10;
  SECURITY_ATTRIBUTES sa = {sizeof sa,NULL,TRUE};
  HANDLE in = CreateFileW(L"CONIN$",GENERIC_READ|GENERIC_WRITE,3,&sa,OPEN_EXISTING,0,NULL);
  HANDLE out = CreateFileW(L"CONOUT$",GENERIC_READ|GENERIC_WRITE,3,&sa,OPEN_EXISTING,0,NULL);
  DWORD beforeIn, beforeOut;
  CONSOLE_CURSOR_INFO cursor;
  if (!GetConsoleMode(in,&beforeIn) || !GetConsoleMode(out,&beforeOut) ||
      !GetConsoleCursorInfo(out,&cursor)) return 11;
  STARTUPINFOW si = {0};
  si.cb = sizeof si;
  si.dwFlags = STARTF_USESTDHANDLES;
  si.hStdInput = in;
  si.hStdOutput = si.hStdError = out;
  PROCESS_INFORMATION p;
  WCHAR command[] = L"tames.exe --menu";
  DeleteFileW(L"ready");
  WCHAR launcher[MAX_PATH];
  DWORD length = GetFullPathNameW(L"..\\tames.exe",MAX_PATH,launcher,NULL);
  if (!length || length >= MAX_PATH ||
      !CreateProcessW(launcher,command,NULL,NULL,TRUE,0,NULL,NULL,&si,&p)) return 12;
  CloseHandle(p.hThread);
  int result = 13;
  FILE *ready = NULL;
  for (int i = 0; i < 500 && !(ready = fopen("ready","r")); i++)
    if (WaitForSingleObject(p.hProcess,20) != WAIT_TIMEOUT) goto done;
  DWORD controller, helper;
  if (!ready || fscanf(ready,"%lu %lu",&controller,&helper) != 2) goto done;
  fclose(ready);
  result = 14;
  if (GetConsoleProcessList(members,4) != 4) goto done;
  for (int i = 0; i < 4; i++)
    if (members[i] != GetCurrentProcessId() && members[i] != p.dwProcessId &&
        members[i] != controller && members[i] != helper) goto done;
  HANDLE owner = OpenProcess(SYNCHRONIZE|PROCESS_TERMINATE,FALSE,controller);
  HANDLE child = OpenProcess(SYNCHRONIZE,FALSE,helper);
  result = 15;
  CONSOLE_CURSOR_INFO hidden = {cursor.dwSize,!cursor.bVisible};
  if (!owner || !child || !SetConsoleMode(in,beforeIn & ~ENABLE_ECHO_INPUT) ||
      !SetConsoleMode(out,beforeOut ^ ENABLE_WRAP_AT_EOL_OUTPUT) ||
      !SetConsoleCursorInfo(out,&hidden)) goto done;
  result = 16;
  BOOL kill = !strcmp(argv[1],"kill");
  if (kill ? !TerminateProcess(owner,1) : !GenerateConsoleCtrlEvent(CTRL_C_EVENT,0)) goto done;
  result = 17;
  DWORD code, afterIn, afterOut;
  if (WaitForSingleObject(p.hProcess,13000) != WAIT_OBJECT_0 ||
      !GetExitCodeProcess(p.hProcess,&code) || code != (kill ? 1u : 23u)) goto done;
  result = 18;
  if (WaitForSingleObject(owner,0) != WAIT_OBJECT_0 || WaitForSingleObject(child,0) != WAIT_OBJECT_0) goto done;
  result = 19;
  if (!GetConsoleMode(in,&afterIn) || !GetConsoleMode(out,&afterOut) ||
      beforeIn != afterIn || beforeOut != afterOut || !GetConsoleCursorInfo(out,&hidden) ||
      cursor.bVisible != hidden.bVisible || cursor.dwSize != hidden.dwSize) goto done;
  result = 0;
done:
  if (result) TerminateProcess(p.hProcess,99);
  return result;
}
`

function controlledClock(t) {
  let clock = Number(process.hrtime.bigint()/1000000n)
  t.mock.timers.enable({apis:['setTimeout']})
  t.mock.method(process.hrtime,'bigint',() => BigInt(clock)*1000000n)
  return (ms = 0, fire = true) => {
    clock += ms
    if (ms && fire) t.mock.timers.tick(ms)
    return clock
  }
}

function controlledChild(t, argv0, args) {
  const child = fork(new URL('../fixtures/windows-stall.mjs',import.meta.url),args,{argv0,
    execArgv:[],stdio:['ignore','ignore','ignore','ipc'],serialization:'advanced',env:{}})
  const exited = once(child,'exit')
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    await exited
  })
  return child
}

test('Windows stall drivers require the exact private QA entries', () => {
  for (const role of ['runner','trial']) {
    const name = role === 'runner' ? 'runner-entry' : role
    const source = readFileSync(new URL('../../src/runtime/'+name+'.mjs',import.meta.url),'utf8')
    const digest = 'a'.repeat(64)
    const qa = stallSource(source,role,digest)
    assert.match(qa,/Atomics.wait/)
    assert.ok(qa.includes(digest))
    assert.throws(() => stallSource(source,role,'other'))
    assert.throws(() => stallSource(source+source,role,digest))
    assert.doesNotMatch(source,/Atomics.wait|windows-stall/)
  }
})

test('Windows active stall ignores heartbeats and quarantines until verified exit', {timeout:8000}, async t => {
  const {dir} = storageFixture(t)
  const tick = controlledClock(t)
  const blocked = Promise.withResolvers()
  let child, progress
  const open = runnerFactory(testRegistry,args => {
    child = controlledChild(t,'active',args)
    child.on('message',message => {
      if (message.type === 'progress' && message.frameNumber > (progress?.frameNumber ?? 0)) {
        message.completedAt = tick(1)
        progress = message
      }
      if (message.type === 'blocked') blocked.resolve(message.step)
    })
    return child
  })
  const options = {root:dir,system:simulated.id,rom:simulated.probe('fixture.sim').rom,scripted:true,audioSink:'silent'}
  const runner = await open(options)
  await presentToMemory(runner)
  await runner.request('advance',{},55)
  assert.equal(progress.frameNumber,5)
  tick(1000)
  const stalled = assert.rejects(runner.request('advance',{},120),{code:'ECHILD'})
  assert.equal(await Promise.race([blocked.promise,runner.closed]),6)
  const deadline = progress.completedAt+10000
  assert.equal(runner.deadline,deadline)
  tick(deadline-2001-tick())
  child.emit('message',{...progress,type:'heartbeat'})
  child.emit('message',{...progress,completedAt:tick()})
  child.emit('message',{...progress,type:'picture',frameNumber:999})
  assert.equal(runner.deadline,deadline)
  tick(1)
  assert.equal(runner.stopping,true)
  await assert.rejects(runner.request('key',{action:'jump',down:true}),{code:'ECHILD'})
  await assert.rejects(open(options),{code:'EBUSY'})
  assert.throws(() => lockGame(runner.ready.game,dir),{code:'EBUSY'})
  const other = await testRunner({...options,rom:simulated.probe('memory.sim').rom})
  try { assert.ok((await presentToMemory(other)).presented) }
  finally { await other.disconnect() }
  tick(1000)
  await stalled
  assert.equal((await runner.closed).signal,'SIGKILL')
  lockGame(runner.ready.game,dir).close()
})

test('Windows paused load shares its deadline with both trials and retains the source', {timeout:10000}, async t => {
  const {dir,root} = storageFixture(t)
  const tick = controlledClock(t)
  const {rom} = simulated.probe('memory.sim'), path = join(root,'game.sim')
  writeFileSync(path,rom)
  const blocked = Promise.withResolvers(), seen = []
  let trial
  const open = runnerFactory(savingRegistry,args => controlledChild(t,'paused',args),{
    allowSlot:true,trial(request,signal,deadline) {
      const {kind} = request.ticket
      seen.push([kind,deadline])
      tick(1000)
      trial = controlledChild(t,'trial',[])
      if (kind === 'load') trial.once('message',reply => blocked.resolve(reply))
      return receiveTrial(trial,request,signal,deadline,savingRegistry)
    }
  })
  const runner = await open({root:fs.realpathSync(dir),system:simulated.id,rom,scripted:true,
    audioSink:'silent',route:{path,direct:true,flags:{video:'blocks'}}})
  await presentToMemory(runner)
  async function pause(at) {
    await runner.request('advance',{},at)
    return (await runner.request('event',{type:'menu'})).status.frameNumber
  }
  const slots = async action => {
    const {stamp,revision} = (await runner.request('slots',{action:'read'})).result
    return runner.request('slots',{action,stamp,revision,confirmed:action,number:1,name:'Saved'})
  }
  const saved = await pause(120)
  assert.equal((await slots('save')).result.status,'committed')
  await runner.request('event',{type:'resume'})
  const frozen = await pause(450)
  assert.ok(frozen > saved)
  const deadline = tick(30000)+10000
  assert.equal(runner.deadline,Infinity)
  const load = slots('load')
  const reply = await Promise.race([blocked.promise,load])
  assert.equal(reply.ticket?.kind,'load')
  assert.equal(reply.result.verified,true)
  assert.deepEqual(seen,[['source',deadline],['load',deadline]])
  assert.equal(runner.deadline,deadline)
  assert.equal(trial.exitCode,null)
  tick(6000)
  const result = await load
  assert.ok(trial.signalCode)
  assert.equal(result.result.status,'unavailable')
  assert.deepEqual(result.status.reasons,['menu'])
  assert.equal(result.status.frameNumber,frozen)
  assert.equal(result.audio.running,false)
  assert.throws(() => lockGame(runner.ready.game,dir),{code:'EBUSY'})
  tick(30000)
  assert.equal((await runner.request('status')).status.frameNumber,frozen)
  assert.equal((await runner.close()).code,0)
})

test('Windows launch shares probe, runner and presentation time including cleanup', async t => {
  const {launchResolved,resolveLaunchV2} = await import('../../src/app/launch.mjs')
  const {capture} = await import('../../src/app/probe.mjs')
  const {dir} = storageFixture(t)
  const tick = controlledClock(t), deadline = tick()+10000
  const destination = await resolveLaunchV2({kind:'demo',demo:'stripe-v1'},{
    root:dir,inspect(request,systems,limit) {
      assert.equal(limit,deadline)
      tick(7000)
      return {status:'ready'}
    }
  })
  assert.equal(destination.screen,'ready')
  const started = Promise.withResolvers()
  let stopped
  const launch = launchResolved(options => {
    assert.equal(options.launchDeadline,deadline)
    return {ready:{},disconnect() { stopped = tick() }}
  },destination,{view:{},beforePresent(runner,signal) {
    started.resolve(signal)
    return new Promise(() => {})
  }})
  const signal = await started.promise
  tick(999)
  assert.equal(signal.aborted,false)
  tick(1)
  assert.equal((await launch).screen,'setup')
  assert.equal(signal.aborted,true)
  assert.equal(stopped,deadline-2000)
  assert.deepEqual(await capture('unreachable',[],10000,undefined,deadline),{status:'timeout'})
  const open = runnerFactory(testRegistry,assert.fail)
  await assert.rejects(open({system:simulated.id,rom:simulated.probe('fixture.sim').rom,
    launchDeadline:deadline}),{code:'ECHILD'})
})

test('Windows initial launch excludes only idle time waiting for a usable pane', {timeout:8000}, async t => {
  const {runApplication} = await import('../../src/app/application.mjs')
  const {resolveSettings} = await import('../../src/data/settings.mjs')
  const {dir} = storageFixture(t)
  const tick = controlledClock(t)
  for (const mode of ['ready','focus','enlarge']) {
    const done = Promise.withResolvers(), deadline = tick()+10000
    let runner, dispatched, prompt
    const app = runApplication({kind:'open'}, {
      root:dir,scripted:true,audioSink:'silent',
      resolve() {
        tick(3000)
        return {screen:'ready',launchDeadline:deadline,system:simulated.id,
          rom:simulated.probe('fixture.sim').rom,settings:resolveSettings()}
      },
      openSession({onInput,pane}) {
        const report = (epoch,columns) => pane.report({epoch,source:'kitty',state:{columns,rows:24}})
        if (mode === 'focus') onInput({type:'focus',focused:false})
        const measured = Promise.resolve().then(() => report(1,mode === 'enlarge' ? 8 : 80))
        return {measured,closed:done.promise,force:done.resolve,setRunner() {},
          view:{request(type,message) {
            if (type !== 'text') return memoryPaint(message)
            prompt = message
            tick(500)
            setImmediate(() => {
              tick(30000)
              if (mode === 'focus') onInput({type:'focus',focused:true})
              report(2,80)
            })
          }}}
      },
      async openRunner(options) {
        dispatched = options.launchDeadline
        runner = await testRunner(options)
        return runner
      },
      observe:() => done.resolve({clean:true})
    })
    try {
      assert.equal((await app).clean,true)
      assert.equal(prompt,{focus:'Waiting for focus',enlarge:'Enlarge the terminal'}[mode])
      assert.equal(dispatched,deadline+(mode === 'ready' ? 0 : 30000))
    } finally { await runner?.disconnect() }
  }
})

test('Windows retry after a paused slot prompt gets a fresh deadline but still rejects a late receipt',async t => {
  const tick = controlledClock(t)
  const system = simulated.id, {rom} = simulated.probe('fixture.sim')
  const {game,identity,descriptor} = testRegistry.prepareBoundary({system,rom})
  let command
  const child = Object.assign(new EventEmitter(),{connected:true,
    send(message) { command = message },
    disconnect() { this.connected = false; this.emit('disconnect') },
    kill() { assert.fail('Already exited') }})
  const open = runnerFactory(testRegistry,() => child,{allowSlot:true})
  const opening = open({system,rom,scripted:true,
    presentPosition:picture => ({pending:picture,receipt:picture})})
  const status = {frameNumber:2,reasons:['menu'],paused:true}
  function reply(extra) { child.emit('message',{...command,status,type:'result',...extra}) }
  reply({type:'ready',game,identity,info:{system,build:descriptor.defaultBuild}})
  const runner = await opening
  const present = runner.request('event',{type:'presented'})
  reply()
  await present
  async function prompt() {
    const load = runner.request('slots',{action:'load'})
    tick(4000)
    reply({result:{status:'uncertain'}})
    await load
    tick(30000)
    assert.equal(runner.deadline,Infinity)
  }
  await prompt()
  const retry = runner.request('slots',{action:'retry'})
  assert.equal(command.deadline,tick()+10000)
  // The retry must still be recognized as a load to accept its picture.
  reply({type:'slot-picture',picture:{session:command.session,branch:'a'.repeat(32)}})
  await Promise.resolve()
  assert.equal(command.type,'slot-receipt')
  assert.ok(command.proof)
  reply({result:{status:'completed'}})
  assert.equal((await retry).result.status,'completed')
  assert.equal(runner.stopping,false)

  await prompt()
  const deadline = tick()+10000
  const late = assert.rejects(runner.request('slots',{action:'retry'}),{code:'ECHILD'})
  const first = command
  assert.equal(first.deadline,deadline)
  tick(4000)
  const queued = assert.rejects(runner.request('slots',{action:'retry'}),{code:'ECHILD'})
  assert.equal(command.deadline,deadline)
  // I/O can be delivered before timers on the next event loop turn.
  tick(4001,false)
  reply({...first,result:{status:'completed'}})
  assert.equal(runner.stopping,true)
  child.emit('exit',1,null)
  await Promise.all([late,queued])
})

test('Windows view loss restores the shell within the remaining detach budget',async t => {
  const tick = controlledClock(t), deadline = tick()+3000
  const input = Object.assign(new PassThrough(),{isTTY:true,setRawMode(raw) { this.isRaw = raw }})
  const events = new EventEmitter(), closed = Promise.withResolvers()
  let disconnected, reset
  const runner = {deadline,closed:closed.promise,close:() => closed.promise,
    disconnect() { disconnected ??= tick(); return closed.promise }}
  const owner = supervise({input,events,runner,onBytes:assert.fail,
    view:{closed:Promise.resolve({code:1})},emergency(bytes) { reset = bytes.toString() }})
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(input.isRaw,true)
  tick(1000)
  assert.equal(disconnected,deadline-2000)
  owner.force('SIGINT')
  tick(1900)
  const result = await owner.closed
  assert.equal(result.reason,'view')
  assert.equal(result.saved,false)
  assert.match(result.warning,/unconfirmed/)
  assert.match(reset,/\x1b\[\?1049l\x1b\[\?25h/)
  assert.equal(input.isRaw,false)
  assert.equal(events.listenerCount('SIGINT'),0)
  assert.ok(tick() < deadline)
})
