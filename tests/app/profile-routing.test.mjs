import assert from 'node:assert/strict'
import {test} from 'node:test'
import {copyFileSync, cpSync, mkdirSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {deflateRawSync} from 'node:zlib'
import {v2Registry as systems, registry} from '../../src/systems/registry.mjs'
import {gameKey, peekCatalogV2, editCatalogV2} from '../../src/data/library/catalog.mjs'
import {verifiedProgress} from '../../src/data/preview.mjs'
import {openWriter} from '../../src/data/upgrade/replay.mjs'
import {repairActivityV2, reconcileGame} from '../../src/data/launch.mjs'
import {ownedIndexesV2} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {trialService} from '../../src/data/storage/trial.mjs'
import {historyRecoveryV2} from '../../src/data/storage/recovery.mjs'
import {generationSnapshot} from '../../src/contracts/snapshot.mjs'
import {storageFixture} from '../fixtures/storage.mjs'
import {memoryPaint, presentToMemory} from '../fixtures/presentation.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {archive} from '../fixtures/archive.mjs'

const project = join(import.meta.dirname,'../..')
const bridges = {gba:'bridge.dylib', gb:'gb-bridge.dylib', gbc:'gb-bridge.dylib'}
const enabled = systems.ids.length === 1 ? ['gba'] : ['gba','gb','gbc']

// Observe real native bindings in the private copy. Trials have no write
// access or inherited environment, so check their trace before the IPC reply.
const trace = `
  import {syncBuiltinESMExports} from 'node:module'
  import {join} from 'node:path'
  import assert from 'node:assert/strict'
  const ffi = process.getBuiltinModule('node:ffi'), open = ffi.dlopen
  const seen = new Set()
  ffi.dlopen = function(path, symbols) {
    if (path.endsWith('bridge.dylib')) {
      seen.add(path)
      assert.equal(seen.size,1)
    }
    return open.apply(this,arguments)
  }
  syncBuiltinESMExports()
  const send = process.send
  process.send = function(message) {
    const identity = message?.ticket?.identity ?? (message?.type === 'ready' && message.identity)
    if (identity) {
      const bridge = ${JSON.stringify(bridges)}[identity.system]
      assert.deepEqual([...seen],[join(import.meta.dirname,'../../.native',bridge)])
    }
    return send.apply(this,arguments)
  }
`

async function install(t) {
  const {root,dir:home} = storageFixture(t)
  const native = join(root,'.native')
  mkdirSync(native,{mode:0o700})
  const add = name => copyFileSync(join(project,'.native',name),join(native,name))
  const remove = name => unlinkSync(join(native,name))
  for (const name of new Set(['legacy-owner','audio.dylib',...enabled.map(id => bridges[id])])) add(name)
  cpSync(join(project,'src'),join(root,'src'),{recursive:true})
  writeFileSync(join(root,'src/systems/trace.mjs'),trace)
  for (const entry of ['runner-entry','trial']) {
    const file = join(root,'src/runtime',entry+'.mjs')
    writeFileSync(file,"import '../systems/trace.mjs'\n" + readFileSync(file,'utf8'))
  }
  const load = file => import(join(root,'src',file+'.mjs'))
  const {doctor} = await load('app/doctor')
  const {resolveLaunchV2} = await load('app/launch')
  const {openPlayerRunner} = await load('app/controller')
  const {runPlayerTrial} = await load('runtime/trial')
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
    assert.deepEqual(runner.ready.info.build,systems.resolve(system).defaultBuild)
    assert.equal((await presentToMemory(runner)).presented,true)
    await action?.(runner)
    assert.equal((await runner.close()).code,0)
    assert.equal(runner.receipt?.outcome,'committed')
  } finally { await runner.disconnect() }
}

test('doctor and launch probes isolate bridge failures and leave offline menu sound independent', async t => {
  assert.deepEqual(registry.ids,['gba'])
  assert.deepEqual(systems.ids.toSorted(),enabled.toSorted())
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
      mkdirSync(flat)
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
