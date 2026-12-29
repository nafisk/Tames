import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {test} from 'node:test'
import {chmodSync, copyFileSync, cpSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {deflateRawSync} from 'node:zlib'
import {createRegistry, v2Registry as systems, registry} from '../../src/systems/registry.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {savingRegistry, simulated, testRegistry} from '../fixtures/console.mjs'
import {recover} from '../../src/app/app.mjs'
import {parseCandidateCommand} from '../../src/app/cli.mjs'
import {openPlayerRunner, runnerFactory} from '../../src/app/controller.mjs'
import {doctor} from '../../src/app/doctor.mjs'
import {resolveLaunchV2} from '../../src/app/launch.mjs'
import {inspectBuild} from '../../src/app/probe.mjs'
import {previewImports} from '../../src/app/reconcile.mjs'
import {candidatePosition, candidateRecovery} from '../../src/app/recovery.mjs'
import {inspectSelection} from '../../src/data/library/selection.mjs'
import {stageManagedImport} from '../../src/data/library/managed.mjs'
import {inventoryTree} from '../../src/data/upgrade/inventory.mjs'
import {gameKey, peekCatalogV2, editCatalogV2} from '../../src/data/library/catalog.mjs'
import {verifiedProgress} from '../../src/data/preview.mjs'
import {openCurrentWriter as openWriter} from '../../src/data/upgrade/replay.mjs'
import {repairActivityV2, reconcileGame} from '../../src/data/launch.mjs'
import {inspectIndexesV2, ownedIndexesV2} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {trialService} from '../../src/data/storage/trial.mjs'
import {historyRecoveryV2} from '../../src/data/storage/recovery.mjs'
import {expectedBuild,gbBuild,generationSnapshot} from '../../src/systems/mgba/compat.mjs'
import {snapshot, storageFixture} from '../fixtures/storage.mjs'
import {memoryPaint, presentToMemory} from '../fixtures/presentation.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {archive} from '../fixtures/archive.mjs'

const project = join(import.meta.dirname,'../..')
const bridges = {gba:'bridge.dylib', gb:'gb-bridge.dylib', gbc:'gb-bridge.dylib'}
import {expectedSystems as enabled} from '../../scripts/verify-release.mjs'

const fixture = testRegistry.resolve(simulated.id)
const registration = {profile: simulated, factory: fixture.factory, bridge: null, builds: fixture.builds}

test('the player rejects retired factories and earlier execution identities before staging', async () => {
  const {runPlayerTrial,openPlayerRunner} = await import('../../src/app/controller.mjs')
  const {fingerprintId} = await import('../../src/contracts/records.mjs')
  const rom = keypadRom()
  const identity = {...systems.prepareBoundary({system:'gba',rom}).identity,buildId:fingerprintId(expectedBuild)}
  assert.throws(() => systems.verifyBoundary(identity),{code:'EINCOMPATIBLE'})
  assert.throws(() => runPlayerTrial({ticket:{identity},rom,input:{}}),{code:'EINCOMPATIBLE'})
  await assert.rejects(openPlayerRunner({system:'gba',identity,rom}),{code:'EINCOMPATIBLE'})
  for (const id of ['gb','gbc']) {
    const retired = systems.descriptors.find(d => d.system === id)
    assert.equal(retired.factory,null)
    assert.equal(retired.bridge,null)
    assert.equal(systems.saveProfile(id,gbBuild),retired.profile.save)
    assert.equal(systems.authorize(id,'preserve').allowed,true)
    assert.throws(() => systems.verifyProbeRequest(id),{code:'EUNSUPPORTED'})
  }
})

test('ordered registrations keep shared suffixes ambiguous and inactive profiles out of selection', () => {
  const gba = registry.resolve('gba')
  const profile = systemProfile({...simulated, extensions: ['.sim', '.gba']})
  const local = createRegistry([
    {profile: gba.profile, factory: gba.factory, bridge: gba.bridge, builds: gba.builds, order: 2},
    {system: 'future', label: 'Future', status: 'planned', order: 1},
    {...registration, profile, order: 0},
    ...['disabled', 'retired'].map(status => ({status, profile: systemProfile({...profile, id: status})}))
  ])
  assert.deepEqual(local.lineup().map(d => d.system), ['simulated', 'future', 'gba'])
  assert.deepEqual(local.ids, ['simulated', 'gba'])
  assert.deepEqual(local.candidates('.GBA'), [profile, gba.profile])
  assert.equal(local.forExtension('game.GBA'), null)
  assert.equal(local.forExtension('game.SIM').profile, profile)
  assert.equal(profile.extension, '.sim')
  assert.equal(systemProfile({...gba.profile, extension: '.other'}).extension, '.other')
  assert.throws(() => profile.extensions.push('.new'))
  assert.throws(() => local.lineup().reverse())
  assert.deepEqual(systems.lineup().map(d => d.system), enabled)
})

test('registration rejects conflicting identities and bindings while allowing identical shared builds', () => {
  const other = {...registration, profile: systemProfile({...simulated, id: 'other'})}
  assert.equal(createRegistry([fixture, other]).resolve('other').defaultBuildId, fixture.defaultBuildId)
  assert.throws(() => createRegistry([fixture, registration]), /Duplicate system/)
  assert.throws(() => createRegistry([fixture, {...other, builds: [{...fixture.defaultBuild, abi: 2}]}]),
    /Conflicting build/)
  assert.throws(() => createRegistry([{...registration, bridge: 'one.dylib'}, {...other, bridge: 'two.dylib'}]),
    /Conflicting build/)
  for (const change of [{system: 'other'}, {profile: Object.freeze({...simulated, probe: null})},
    {order: -1}, {label: ' '}, {status: 'unknown'}, {status: 'disabled'}, {status: 'retired'},
    {status: 'planned'}, {builds: []}, {builds: [fixture.defaultBuild, {...fixture.defaultBuild}]}])
    assert.throws(() => createRegistry([{...registration, ...change}]))
  for (const extensions of [[], ['.ok', '.ok'], ['.ok', '../bad']])
    assert.throws(() => systemProfile({...simulated, extensions}))
})

test('operation policy requires a matching ready build and limits offline and inactive access', () => {
  const inactive = ['planned', 'disabled', 'retired']
  const local = createRegistry([fixture, ...inactive.map(status => ({
    system: status, label: status, status, builds: fixture.builds
  }))])
  const {system, defaultBuildId: buildId} = fixture
  const ready = {status: 'ready', system, buildId}
  const {authorize} = local
  assert.equal(authorize(system, 'probe').allowed, true)
  for (const op of ['play', 'import', 'recover', 'test-rom', 'migrate', 'repair', 'reset', 'load', 'undo', 'save']) {
    assert.equal(authorize(system, op, ready).allowed, true)
    assert.equal(authorize(system, op).allowed, false)
    for (const status of ['missing', 'incompatible'])
      assert.deepEqual(authorize(system, op, {...ready, status}), {allowed: false, reason: status})
    for (const id of [...inactive, 'unknown'])
      assert.equal(authorize(id, op, {...ready, system: id}).allowed, false)
  }
  for (const id of [...inactive, 'unknown']) {
    assert.equal(authorize(id, 'probe').allowed, false)
    assert.throws(() => local.verifyProbeRequest(id), {code: 'EUNSUPPORTED'})
    assert.throws(() => local.prepareBoundary({system: id}), {code: 'EUNSUPPORTED'})
    assert.equal(authorize(id, 'backup').allowed, false)
    assert.equal(authorize(id, 'backup', {newDestination: true}).allowed, id === 'disabled')
    assert.equal(authorize(id, 'inspect').allowed, id === 'disabled')
  }
  assert.equal(authorize('retired', 'preserve').allowed, true)
  assert.equal(authorize(system, 'unknown', ready).allowed, false)
  assert.equal(authorize(system, 'play', {...ready, system: 'other'}).allowed, false)
  assert.equal(authorize(system, 'play', {...ready, buildId: '0'.repeat(64)}).allowed, false)
  for (const status of ['missing', 'incompatible']) {
    assert.equal(authorize(system, 'inspect', {status}).allowed, true)
    assert.equal(authorize(system, 'backup', {status, newDestination: true}).allowed, true)
    assert.equal(authorize(system, 'export-cartridge', {status}).allowed, false)
    assert.equal(authorize(system, 'export-cartridge', {status, verified: true}).allowed, true)
    assert.equal(authorize(system, 'remove-copy', {status, confirmed: true}).allowed, false)
    assert.equal(authorize(system, 'remove-copy', {status, managed: true}).allowed, false)
    const removal = {status, managed: true, confirmed: true}
    assert.equal(authorize(system, 'remove-copy', removal).allowed, true)
    assert.equal(authorize('disabled', 'remove-copy', removal).allowed, false)
  }
})

// Observe real native bindings in the private copy. Trials have no write
// access or inherited environment, so check their trace before the IPC reply.
const trace = `
  import {syncBuiltinESMExports} from 'node:module'
  import {basename,dirname,join} from 'node:path'
  import {lstatSync} from 'node:fs'
  import assert from 'node:assert/strict'
  const ffi = process.getBuiltinModule('node:ffi'), open = ffi.dlopen
  const seen = new Set()
  ffi.dlopen = function(path, symbols) {
    if (path.endsWith('bridge.dylib')) {
      const stamp = process.permission ? process.argv[2] : process.env.TAMES_CORE_STAMP
      assert.equal(basename(dirname(path)),'tames-core-'+stamp.split(':')[0])
      assert.equal(lstatSync(path).mode & 0o777,0o400)
      if (process.permission) {
        assert.equal(process.ppid,${process.pid})
        const library = join(import.meta.dirname,'../../data')
        assert.equal(process.permission.has('fs.write',library),false)
        assert.equal(process.permission.has('fs.read',library),false)
        assert.equal(process.permission.has('fs.read',join(import.meta.dirname,'../../.native',basename(path))),false)
      } else assert.equal(lstatSync(dirname(path)).mode & 0o777,0o700)
      if (process.argv0 === 'tames-core-probe')
        assert.equal(basename(path),${JSON.stringify(bridges)}[process.argv[2]])
      seen.add(path)
      assert.equal(seen.size,1)
    }
    return open.apply(this,arguments)
  }
  syncBuiltinESMExports()
  let migration
  const send = process.send
  if (send) process.send = function(message) {
    if (message?.type === 'trial-request' && message.ticket.kind === 'migrate') {
      assert.equal(message.ticket.branch,0)
      assert.equal(message.ticket.session,message.session)
      assert.equal(message.sequence,2)
      assert.equal(migration,undefined)
      migration = message.ticket.operation
    }
    if (message?.type === 'ready' && message.action === 'activate') assert.ok(migration)
    const identity = message?.ticket?.identity ?? (message?.type === 'ready' && message.identity)
    if (identity) {
      const bridge = ${JSON.stringify(bridges)}[identity.system]
      assert.deepEqual([...seen].map(path => basename(path)),[bridge])
    }
    return send.apply(this,arguments)
  }
`

async function install(t) {
  const {root,dir:home} = storageFixture(t)
  chmodSync(home,0o700)
  const native = join(root,'.native')
  mkdirSync(native,{mode:0o700})
  const add = name => copyFileSync(join(project,'.native',name),join(native,name))
  const remove = name => unlinkSync(join(native,name))
  for (const name of new Set(['legacy-owner','audio.dylib',...enabled.map(id => bridges[id])])) add(name)
  cpSync(join(project,'src'),join(root,'src'),{recursive:true})
  writeFileSync(join(root,'src/systems/trace.mjs'),trace)
  for (const entry of ['runtime/runner-entry','runtime/trial','app/probe']) {
    const file = join(root,'src',entry+'.mjs')
    writeFileSync(file,"import '../systems/trace.mjs'\n" + readFileSync(file,'utf8'))
  }
  const load = file => import(join(root,'src',file+'.mjs'))
  const {doctor} = await load('app/doctor')
  const {resolveLaunchV2} = await load('app/launch')
  const {openPlayerRunner,runPlayerTrial} = await load('app/controller')
  return {root,home,add,remove,load,openPlayerRunner,runPlayerTrial,
    doctor:() => doctor({root:home,liveAudio:{status:'available'}}),
    resolve:request => resolveLaunchV2(request,{root:home,interactive:false})}
}

function present(picture) {
  const pending = {...picture,action:'frame',kind:'first',epoch:1,paneRevision:2,geometry:2,sequence:3,ticket:4}
  return {pending,receipt:memoryPaint(pending)}
}

async function play(f, target, action) {
  assert.equal(target.screen,'ready',target.message)
  const {system,identity,rom,root,route} = target
  const runner = await f.openPlayerRunner({system,identity,rom,root,route,
    scripted:true,audioSink:'silent',presentPosition:present})
  try {
    assert.equal(runner.ready.info.system,system)
    assert.deepEqual(runner.ready.info.build,(f.systems ?? systems).resolve(system).defaultBuild)
    assert.equal((await presentToMemory(runner)).presented,true)
    const result = await action?.(runner)
    assert.equal((await runner.close()).code,0)
    assert.equal(runner.receipt?.outcome,'committed')
    return result
  } finally { await runner.disconnect() }
}

test('the first simulated profile imports, plays, saves and resumes before being disabled', async t => {
  const {root:folder,dir:home} = storageFixture(t)
  const root = realpathSync(home)
  const system = simulated.id
  const registry = savingRegistry
  const inspect = request => ({status:'ready', ...registry.verifyBuild(request.system,fixture.defaultBuild)})
  const options = {root,systems:registry,inspect,interactive:false}
  const liveBuild = inspect({system})
  const {builds} = await doctor({root,registry,liveAudio:{status:'available'},liveBuild})
  assert.deepEqual(registry.ids,[system,'gba'])
  assert.deepEqual(Object.keys(builds),[system,'gba'])
  assert.deepEqual(builds.simulated,{status:'ready',build:fixture.defaultBuild})
  assert.equal(builds.gba.status,'ready')
  assert.equal((await resolveLaunchV2({kind:'library'},options)).system,system)

  const path = join(folder,'game.sim')
  const {rom,identity:game} = simulated.probe('memory.sim')
  const key = gameKey(game), id = system + ':' + game.digest
  writeFileSync(path,rom)
  const token = await inspectSelection(path,{registry})
  assert.deepEqual(token.game,game)
  const added = await previewImports(root,[{token,label:token.name}],{registry,inspect}).confirm()
  assert.equal(added.selected,key)
  unlinkSync(path)
  const first = await resolveLaunchV2({kind:'play',id},options)
  assert.equal(first.screen,'ready',first.message)
  assert.equal(first.route.path,join(root,'roms',key+'.sim'))
  assert.deepEqual(first.rom,rom)
  const player = {systems:registry,openPlayerRunner:runnerFactory(registry,(args,opts) =>
    fork(new URL('../fixtures/console.mjs',import.meta.url),args,opts))}
  const saved = await play(player,first,async runner => {
    assert.equal(runner.ready.resumed,false)
    assert.equal(runner.ready.preparation.settings.actual.bindings.jump,'j')
    await runner.request('key',{action:'duck',down:true})
    const {result:{frame},status} = await runner.request('advance',{},100)
    assert.equal(frame.buttons,2)
    assert.equal(frame.number,status.frameNumber)
    await runner.request('event',{type:'menu'})
    const {settings} = await runner.request('settings',{op:'edit',scope:'game',field:'bindings.jump',value:'z'})
    assert.equal(settings.actual.bindings.jump,'z')
    return frame
  })
  const dir = join(root,'games',key)
  const {current} = inspectIndexesV2(dir,game)
  const {manifest,payloads} = positionReader(fixture.defaultBuild,undefined,registry.saveProfile).read(dir,current)
  assert.equal(manifest.frameNumber,saved.number)
  assert.deepEqual(payloads.state,Buffer.of(saved.number))
  assert.deepEqual(payloads.battery,Buffer.of(2))
  assert.deepEqual(payloads.frame,Buffer.copyBytesFrom(saved.pixels))
  const resume = await resolveLaunchV2({kind:'resume',id},options)
  assert.deepEqual(resume.identity,first.identity)
  await play(player,resume,async runner => {
    assert.equal(runner.ready.resumed,true)
    assert.equal(runner.ready.preparation.settings.actual.bindings.jump,'z')
    const restored = await runner.request('advance')
    assert.equal(restored.result.stats.steps,0)
    assert.equal(restored.status.frameNumber,manifest.frameNumber)
    assert.deepEqual(Buffer.copyBytesFrom(restored.result.frame.pixels),payloads.frame)
    assert.deepEqual((await runner.request('memory')).result,payloads.battery)
    await runner.request('key',{action:'jump',down:true})
    const {result:{frame}} = await runner.request('advance',{},17)
    assert.equal(frame.number,payloads.state[0]+1)
    assert.equal(frame.buttons,1)
  })

  await disabledRoutes(t,folder,resume,liveBuild)
})

async function disabledRoutes(t,folder,{root,rom,identity,route,entry},liveBuild) {
  const {game} = entry
  const {system,digest} = game, key = gameKey(game), id = system+':'+digest
  const [sim,gba] = savingRegistry.descriptors
  const disable = ({profile,builds}) => ({profile,builds,status:'disabled'})
  const disabled = createRegistry([disable(sim),gba])
  const noGba = createRegistry([sim,disable(gba)])
  const unexpected = t.mock.fn(() => assert.fail('Unexpected probe, runner or trial'))
  const options = {root,systems:disabled,inspect:unexpected,run:unexpected,present:unexpected,interactive:false}
  const path = join(folder,'game.gba'), bytes = keypadRom()
  writeFileSync(path,bytes,{mode:0o600})
  const legacy = gba.profile.identify(bytes)
  const destination = join(folder,'recovery')
  const dir = join(root,'games',key)
  const {current} = inspectIndexesV2(dir,game)
  const shown = {...current,automatic:current.automatic.ref}

  // Leave a real ready journal for the next owner. T213 covers all three interruption points.
  const writer = await openWriter(root,{registry:savingRegistry})
  try {
    const lock = writer.claim({games:[game]}).sessions.get(key)
    stageManagedImport(writer,lock,{game,rom})
  } finally { writer.close() }
  const before = inventoryTree(folder)
  const unsupported = {code:'EUNSUPPORTED'}
  for (const [name,check] of [
    ['launch',async () => {
      for (const request of [{kind:'auto'},{kind:'play',id},{kind:'resume',id},
        {kind:'slot',key,slot:1,confirmed:'load',expectedRevision:current.revision}]) {
        const target = await resolveLaunchV2(request,options)
        assert.equal(target.screen,'setup')
        assert.equal(target.report.system,system)
      }
      assert.equal((await resolveLaunchV2({kind:'open',path:entry.path},options)).screen,'open')
      await assert.rejects(runnerFactory(disabled,unexpected)({system,rom,identity,route,root}),unsupported)
    }],
    ['recover',async () => {
      assert.throws(() => parseCandidateCommand(['recover',path,destination],'tames',noGba),{code:'EUSAGE'})
      await assert.rejects(recover({path,destination},{root,registry:noGba,inspect:unexpected}),unsupported)
    }],
    ['test ROM',async () => {
      assert.throws(() => parseCandidateCommand(['--test-rom'],'tames',noGba),{code:'EUSAGE'})
      const demo = await resolveLaunchV2({kind:'demo',demo:'stripe-v1'},{...options,systems:noGba})
      assert.equal(demo.screen,'setup')
      assert.equal(demo.report.system,'gba')
    }],
    ['pending import',async () => {
      const owner = await openWriter(root,{registry:disabled,inspectImport:unexpected})
      try { assert.throws(() => owner.claim({games:[game]}),unsupported) }
      finally { owner.close() }
    }],
    ['probes',async () => {
      const {builds} = await doctor({root,registry:disabled,liveAudio:{status:'available'},liveBuild})
      assert.equal(builds.simulated.status,'unavailable')
      assert.equal(builds.gba.status,'ready')
      assert.equal((await inspectBuild({system:'gba',run:unexpected},noGba)).status,'unavailable')
    }],
    ...['reset','load','undo'].map(action => [action,async () => {
      const command = {action,confirmed:action,...(action === 'load' && {number:1})}
      const result = await candidatePosition({entry,shown,command},options)
      assert.equal(result.selected,key)
      assert.match(result.notice,/unavailable/)
    }]),
    ['migration',async () => {
      const owner = await openWriter(root,{registry:noGba})
      try { await assert.rejects(reconcileGame(owner,legacy,path,unexpected,gba.defaultBuild),unsupported) }
      finally { owner.close() }
    }]
  ]) {
    await check()
    assert.equal(unexpected.mock.callCount(),0,name)
    assert.deepEqual(inventoryTree(folder),before,name)
  }

  const page = await candidateRecovery({...options,entry})
  try {
    assert.deepEqual(page.model.items.map(item => item.id),['cancel','inspect','copy'])
    const press = (page,name) => page.handle({type:'ui',key:{name}})
    press(page,'end')
    const field = await press(page,'return')
    await field.handle({type:'paste',text:destination})
    assert.match((await press(field,'return')).model.warning,/copied and checked/)
  } finally { await page.close() }
  assert.equal(unexpected.mock.callCount(),0)
  const original = snapshot(dir)
  assert.deepEqual(snapshot(join(destination,'game')),original.filter(([name]) => name !== 'session.lock'))
  assert.deepEqual(inventoryTree(folder,new Set(['recovery'])),before)

  const target = await resolveLaunchV2({kind:'open',path},{root,systems:disabled,interactive:false})
  assert.equal(target.system,'gba')
  await play({openPlayerRunner},target)
  const rows = peekCatalogV2(root,{registry:disabled}).entries
  assert.equal(verifiedProgress(root,rows.find(row => row.game.system === 'gba'),undefined,disabled),true)
  assert.deepEqual(snapshot(dir),original)
  assert.deepEqual(readFileSync(entry.path),rom)
}

test('doctor and launch probes isolate bridge failures and leave offline menu sound independent', async t => {
  assert.equal(registry,systems)
  assert.deepEqual(registry.ids,['gba'])
  assert.deepEqual(systems.ids, enabled)
  const f = await install(t)
  const {warmMenuAudio} = await f.load('app/menu-audio')
  const {inspectCommand} = await f.load('app/inspection')
  const {inspectBuild} = await f.load('app/probe')
  const report = await f.doctor()
  assert.deepEqual(report.build,report.builds.gba)
  assert.deepEqual(Object.keys(report.builds).toSorted(),enabled.toSorted())
  const paths = {}
  for (const system of enabled) {
    const path = paths[system] = join(f.root,'game.'+system)
    writeFileSync(path,system === 'gba' ? keypadRom() : handheld({model:'dual'}))
    assert.equal(report.builds[system].status,'ready')
    assert.equal(report.builds[system].adapter,system === 'gba' ? 'mgba' : 'mgba-gb')
  }
  for (const system of [undefined,'nes',...Object.keys(bridges).filter(id => !enabled.includes(id))]) {
    const result = await inspectBuild({system,run:() => assert.fail('Unsupported system probed')})
    assert.equal(result.status,'incompatible')
  }
  for (const missing of new Set(enabled.map(id => bridges[id]))) {
    f.remove(missing)
    const {builds} = await f.doctor()
    for (const system of enabled) {
      const blocked = bridges[system] === missing
      assert.equal(builds[system].status,blocked ? 'missing' : 'ready')
      const target = await f.resolve({kind:'open',path:paths[system]})
      if (!blocked) {
        await play(f,target)
        continue
      }
      assert.equal(target.screen,'setup')
      assert.equal(target.report.system,system)
      assert.ok(builds[system].fix)
    }
    f.add(missing)
  }
  for (const file of new Set(enabled.map(id => bridges[id]))) f.remove(file)
  const probes = {run:async () => ({status:'missing'})}
  const {out} = await inspectCommand({kind:'doctor'},{root:f.home,probes})
  for (const system of enabled) assert.match(out,new RegExp(system.toUpperCase() + ' build +missing'))
  const json = await inspectCommand({kind:'doctor',json:true},{root:f.home,probes})
  for (const system of enabled) assert.equal(JSON.parse(json.out).builds[system].status,'missing')
  const audio = warmMenuAudio({offline:true})
  try {
    assert.equal(await audio.ready,true)
    assert.ok(audio.play('move'))
  } finally { await audio.close() }
})

test('install checks reject a different build, architecture, dependency, mode and optional pin before spawn',async t => {
  const f = await install(t)
  const {stageBridge} = await f.load('systems/adapter')
  const {v2Registry} = await f.load('systems/registry')
  const path = join(f.root,'.native',bridges.gba)
  const bytes = readFileSync(path)
  const gba = v2Registry.resolve('gba')
  const dependency = process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6'
  for (const offset of [bytes.indexOf(gba.defaultBuild.revision),bytes.indexOf(dependency),
    process.platform === 'darwin' ? 4 : 18]) {
    assert.ok(offset >= 0)
    const changed = Buffer.from(bytes)
    changed[offset] ^= 1
    writeFileSync(path,changed)
    assert.throws(() => stageBridge(gba),/incompatible/)
  }
  writeFileSync(path,bytes)
  chmodSync(path,0o666)
  assert.throws(() => stageBridge(gba),/Invalid staged/)
  assert.throws(() => stageBridge(systems.resolve('gba')),/Unsupported native/)
  if (v2Registry.has('gb')) {
    const file = join(f.root,'.native',bridges.gb)
    const changed = readFileSync(file)
    changed[changed.length-1] ^= 1
    writeFileSync(file,changed)
    assert.throws(() => stageBridge(v2Registry.resolve('gb')),/GB bridge fingerprint/)
    const {inspectBuild} = await f.load('app/probe')
    assert.equal((await inspectBuild({system:'gb'})).status,'incompatible')
  }
})

async function changes(runner, actions = ['save','load','undo','reset','restore']) {
  await runner.request('advance',{},400)
  await runner.request('event',{type:'menu'})
  for (const action of actions) {
    const {result:{revision,stamp,status}} = await runner.request('slots',{action:'read'})
    assert.equal(status,'ready')
    const number = ['save','load'].includes(action) ? 4 : undefined
    const {result} = await runner.request('slots',{action,number,confirmed:action,revision,stamp})
    assert.equal(result.status,action === 'save' ? 'committed' : 'completed',action)
  }
}

if (enabled.includes('gb')) test('the same dual-mode game keeps separate positions without the GBA bridge', async t => {
  const f = await install(t)
  f.remove(bridges.gba)
  const rom = handheld({model:'dual'})
  for (const system of ['gb','gbc']) {
    const path = join(f.root,'fixture.'+system)
    writeFileSync(path,rom)
    const target = await f.resolve({kind:'open',path})
    assert.equal(target.system,system)
    await play(f,target,runner => changes(runner,['save','load','undo']))
  }
  const {entries} = peekCatalogV2(f.home)
  assert.deepEqual(entries.map(row => row.game.system).sort(),['gb','gbc'])
  assert.equal(entries[0].game.digest,entries[1].game.digest)
  for (const row of entries) {
    assert.equal(verifiedProgress(f.home,row),true)
    const id = row.game.system+':'+row.game.digest
    const target = await f.resolve({kind:'resume',id})
    assert.equal(target.system,row.game.system)
    await play(f,target,runner => assert.equal(runner.ready.resumed,true))
  }
})

for (const system of enabled) {
  test(system+' routes ZIP, saved launches, slot trials, repair and recovery', t =>
    exercise(t,system,system === 'gba'))
  if (system !== 'gba') test(system+' MBC1 reset, recovery and adoption', t => exercise(t,system,true))
}

async function exercise(t, system, portableMemory) {
  const f = await install(t)
  if (enabled.length > 1) f.remove(system === 'gba' ? bridges.gb : bridges.gba)
  const path = join(f.root,'game.zip')
  const rom = system === 'gba' ? keypadRom() : handheld({model:'dual',...(portableMemory && {type:3,ramSize:2})})
  writeFileSync(path,archive([{name:'game.'+system,data:rom,method:8}]).bytes)
  const first = await f.resolve({kind:'open',path})
  assert.equal(first.system,system)
  await play(f,first,portableMemory ? changes : runner => changes(runner,['save','load','undo']))
  const [entry] = peekCatalogV2(f.home).entries
  const {game} = entry
  assert.equal(game.system,system)
  assert.equal(verifiedProgress(f.home,entry),true)
  const id = system+':'+game.digest, key = gameKey(game)
  const target = await f.resolve({kind:'resume',id})
  assert.deepEqual(target.identity,first.identity)
  await play(f,target,runner => assert.equal(runner.ready.resumed,true))
  const lease = await openWriter(f.home)
  try {
    const lock = lease.claim({games:[game]}).sessions.get(key)
    const {profile,defaultBuild} = systems.resolve(system)
    const positions = positionReader(defaultBuild)
    const read = () => positions.read(lock.dir,ownedIndexesV2(lock).current)
    const trial = trialService(f.runPlayerTrial,undefined,undefined,systems)
    const owner = historyRecoveryV2(lock,{positions,trial,present,aspect:profile.aspect,readRom:() => rom,
      async verify(data,ref) {
        const {snapshot} = await trial(lock,rom,'upgrade',generationSnapshot(data,ref))
        return {id:ref.hash,hashes:snapshot.hashes,snapshot}
      }})
    await editCatalogV2(lease,data => { data.target = null; data.entries[0].activity = null })
    assert.equal((await repairActivityV2(lease,lock)).status,'target')
    const [choice] = owner.inspect().choices
    assert.ok(choice)
    const restored = await owner.restore({choice,destination:join(f.root,'backup'),confirmed:'restore-earlier'})
    assert.equal(restored.outcome,'completed')
    assert.deepEqual(read().ref,choice.ref)
    const active = read()
    const portable = owner.inspect().portable
    assert.equal(portable.canTravel,portableMemory)
    if (portableMemory) {
      const copy = owner.exportSave({choice:portable,destination:join(f.root,'cart'),kind:'cartridge',confirmed:'export'})
      const input = owner.incoming(portable,copy.destination)
      const reviewed = await owner.prepare({choice:portable,input,destination:join(f.root,'adoption'),confirmed:'trial'})
      assert.equal(reviewed.verified,true)
      assert.equal((await owner.adopt('adopt')).outcome,'completed')
      assert.notEqual(read().ref.id,active.ref.id)
      assert.equal(read().manifest.game.system,system)
    }
    if (system !== 'gba') {
      await assert.rejects(reconcileGame(lease,game,entry.path,trial,defaultBuild,lock),{code:'EIDENTITY'})
      await assert.rejects(trial(lock,rom,'migrate',generationSnapshot(active,active.ref)))
    } else {
      const flat = join(f.root,'flat')
      mkdirSync(flat,{mode:0o700})
      const {state,battery,frame} = active.payloads
      const pack = bytes => deflateRawSync(bytes).toString('base64')
      const record = {version:1,id:game.digest,style:0,scene:0,frames:active.manifest.frameNumber,
        game:{build:defaultBuild.revision,ram:pack(battery),state:pack(state),picture:pack(frame)}}
      writeFileSync(join(flat,game.digest+'.json'),JSON.stringify(record),{mode:0o600})
      const writer = await openWriter(flat)
      try {
        const {migration} = await reconcileGame(writer,game,entry.path,trial,defaultBuild)
        assert.equal(migration.index.game.system,'gba')
      } finally { writer.close() }
      // Activation must relay migration while the worker still owns branch zero.
      const runner = await f.openPlayerRunner({system,rom,root:flat,standby:true,scripted:true,
        audioSink:'silent',route:{path:entry.path,direct:true}})
      try {
        assert.equal(runner.ready.reserved,true)
        await runner.activate()
        assert.equal(runner.ready.resumed,true)
        assert.equal(runner.ready.saves.branch,0)
      } finally { await runner.disconnect() }
    }
  } finally { lease.close() }
  f.remove(bridges[system])
  const {candidatePosition} = await f.load('app/recovery')
  const blocked = await candidatePosition({entry,shown:{},command:{action:'reset'}},
    {root:f.home,systems,run:() => assert.fail('Missing core started a trial')})
  assert.equal(blocked.system,system)
  assert.match(blocked.notice,/unavailable/)
  for (const request of [{kind:'auto'},{kind:'resume',id},{kind:'play',id},
    {kind:'slot',key,slot:4,expectedRevision:1,confirmed:'load'}]) {
    const result = await f.resolve(request)
    assert.equal(result.screen,'setup')
    assert.equal(result.report.system,system)
  }
}

if (enabled.includes('gbc')) test('GBC MBC3 trials restore the saved clock before live play advances it', async t => {
  const f = await install(t)
  f.remove(bridges.gba)
  const path = join(f.root,'clock.gbc')
  writeFileSync(path,handheld({model:'cgb',type:0x10,ramSize:2}))
  const first = await f.resolve({kind:'open',path})
  await play(f,first,changes)
  const [entry] = peekCatalogV2(f.home).entries
  assert.equal(verifiedProgress(f.home,entry),true)
  const target = await f.resolve({kind:'auto'})
  assert.deepEqual(target.identity,first.identity)
  await play(f,target,runner => assert.equal(runner.ready.resumed,true))
})
