import {registry as legacyRegistry} from '../../fixtures/mgba.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {test} from 'node:test'
import {storageFixture} from '../../fixtures/storage.mjs'
import {game, capture, build, manifest, savedMoment} from '../../fixtures/records.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {publishWindowsFile} from '../../../src/data/files.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {initializeIndex, checkpointIndex, publishIndex, classifyIndexes} from '../../../src/data/storage/index.mjs'
import {saveWriter, saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {checkV2Crashes} from '../../fixtures/v2-crashes.mjs'
import {expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {ownedIndexesV2, publishIndexV2, classifyIndexesV2} from '../../../src/data/storage/index.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {inspectRecoveryV2} from '../../../src/data/storage/recovery.mjs'
import {boundaryIdentity, checksum, filenames, fingerprintId} from '../../../src/contracts/records.mjs'
import {runStorageWorkerV2} from '../../../src/data/storage/worker.mjs'
import {MessageChannel, Worker} from 'node:worker_threads'
import {EventEmitter, once} from 'node:events'

test('Windows publication needs the registered controller and a live lease', () => {
  const publish = lock => publishWindowsFile(lock, 'C:\\test\\stage', 'C:\\test\\record', Buffer.alloc(0), null)
  assert.throws(() => publish({assertHeld() { throw Error('Closed lease') }}), /Closed lease/)
  assert.throws(() => publish({assertHeld() {}}), /Verified Windows file service unavailable/)
})

if (process.platform === 'win32') {
  test('Windows registered file publication', () => registeredPublication(false))
  test('Windows registered save recovery', () => registeredPublication(true))
}

async function registeredPublication(recovery) {
  const {join} = await import('node:path')
  const {execFileSync} = await import('node:child_process')
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  // Instrument only this disposable copy. Keep native publication and
  // FlushFileBuffers real, including the failed flush on a read-only handle.
  const service = join(stage,'src/data/files.mjs')
  const publish = 'stage.publish(destination)'
  const check = "file.check(['create','resume','sync'].includes(operation))"
  fs.writeFileSync(service,fs.readFileSync(service,'utf8')
    .replace(publish,publish + '\n    globalThis.promoted?.(target)')
    .replace('openWindowsFile(path, operation)', 'openWindowsFile(path, globalThis.accessMode?.(path,operation) ?? operation)')
    .replace(check,`try { ${check} }
    catch (error) { globalThis.flushError?.(path,error.code); throw error }
    if (operation === 'sync') globalThis.flushed?.(path)`))
  // Re-seal the private controller with a synthetic store and the real DLL.
  const shared = `
    import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {openWindowsFile} from './src/systems/identity.mjs'
    import {lockSettings} from './src/data/lock.mjs'
    import {createPrivateDirectory, publishWindowsDirectory, publishWindowsFile,
      readPrivate, readWindowsRecord, writeNew} from './src/data/files.mjs'
    await import('./src/systems/windows.mjs')
    import {once} from 'node:events'
    import {MessageChannel} from 'node:worker_threads'
    import {basename,dirname} from 'node:path'
    import {boundaryIdentity,limits} from './src/contracts/records.mjs'
    import {createRegistry} from './src/systems/registry.mjs'
    import {gba} from './src/systems/profile.mjs'
    import {candidateBuild,verifyCandidateBuild} from './src/systems/mgba/compat.mjs'
    import {openCurrentWriter} from './src/data/upgrade/replay.mjs'
    import {runStorageWorkerV2} from './src/data/storage/worker.mjs'
    import {inspectIndexesV2} from './src/data/storage/index.mjs'
    import {positionReader} from './src/data/storage/read.mjs'
    import {sessionBusy} from './src/data/lock.mjs'
    ${capture}
    ${savedMoment}
    ${moment}
    import {testRom} from './src/diagnostics/test-rom.mjs'
    const rom = testRom()
    const game = ${recovery ? 'gba.identify(rom)' : JSON.stringify(game)}
    const build = verifyCandidateBuild({...candidateBuild,
      options:'bfc241581a592acf1932fcbe9043ed5a8f8eb1d7916485473ee092058376fe1e'})
    const systems = createRegistry([{profile:gba,factory:'fixture',bridge:null,builds:[build]}])
    const store = join(import.meta.dirname,'inputs',${recovery ? 'process.argv[2]' : "'checkpoints'"})
    const dir = join(store,'games',game.system,game.digest)
    const primary = join(dir,'game.json'), fallback = join(dir,'game.previous.json')
    const session = 'checkpoint', identity = boundaryIdentity(game,build)
  `
  fs.writeFileSync(join(stage,'terminal.mjs'),shared + (recovery ? recoveryController() : `
    const root = join(import.meta.dirname,'inputs','publication')
    createPrivateDirectory(root)
    const lock = lockSettings(root)
    const temp = join(root,'.stage'), path = join(root,'settings.json')
    const first = Buffer.from('{"revision":1}'), next = Buffer.from('{"revision":2}')
    const publish = (bytes,prior,owner = lock) => publishWindowsFile(owner,temp,path,bytes,prior)
    const record = () => readWindowsRecord(path,32,{sync:true})
    writeNew(temp,first)
    assert.throws(() => publish(next,null),{code:'ESTALE'})
    publish(first,null)
    const prior = record()
    const reader = openWindowsFile(path,'read')
    writeNew(temp,next)
    assert.throws(() => publish(next,null),{code:'EEXIST'})
    assert.throws(() => publish(next,{...prior,bytes:next}),{code:'ESTALE'})
    assert.deepEqual(record(),prior)
    publish(next,prior)
    assert.deepEqual(reader.read(Buffer.alloc(first.length)),first)
    assert.throws(() => reader.check(),{code:'ESTALE'})
    reader.close()
    const current = record()
    assert.deepEqual(current.bytes,next)
    assert.notEqual(current.info.ino,prior.info.ino)
    writeNew(temp,next)
    publish(next,current)
    writeNew(temp,first)
    assert.throws(() => publish(first,current),{code:'ESTALE'})
    let checks = 0
    const owner = {assertHeld() {
      lock.assertHeld()
      if (++checks === 3) throw Error('Lost confirmation')
    }}
    assert.throws(() => publish(first,record(),owner),{code:'EUNCERTAIN'})
    assert.deepEqual(record().bytes,first)
    createPrivateDirectory(temp)
    writeNew(join(temp,'part'),next)
    const final = join(root,'generation')
    const verify = dir => readPrivate(join(dir,'part'),32).equals(next)
    publishWindowsDirectory(lock,temp,final,verify)
    assert.ok(verify(final))
    lock.close()
    assert.throws(() => publish(next,null),/closed/)
    console.log('Windows publication passed')

    const {port1,port2} = new MessageChannel()
    const receive = () => once(port1,'message').then(([reply]) => reply)
    const ready = receive()
    await runStorageWorkerV2(port2,{root:store,game,build,identity,session},systems,{openWriter:openCurrentWriter})
    const opened = await ready
    assert.equal(opened.ready,true,opened.error)
    const events = []
    let failFlush = false
    globalThis.promoted = target => {
      if (dirname(target) === join(dir,'generations'))
        events.push(basename(target).startsWith('.retired-') ? 'retire' : 'generation')
      if (dirname(target) === dir) events.push(basename(target))
    }
    globalThis.accessMode = (file,mode) => {
      if (failFlush && file === primary && mode === 'sync' && events.includes('game.json')) {
        return 'read'
      }
    }
    globalThis.flushError = (file,code) => {
      if (file === primary) events.push('failed flush ' + code)
    }
    globalThis.flushed = file => {
      if (events.includes('game.json') && dirname(file) === dir) events.push('flush ' + basename(file))
    }
    async function send(sequence, op = 'submit') {
      events.length = 0
      const reply = receive()
      const request = op === 'submit' ? {session,branch:0,sequence,revision:sequence-1,
        kind:'manual',snapshot:moment(sequence,build)} : undefined
      port1.postMessage({id:sequence,op,request})
      const message = await reply
      assert.equal(message.id,sequence)
      return message
    }
    const selected = () => inspectIndexesV2(dir,game)
    const positions = positionReader(build)
    function verifyFrame(index, seed) {
      const {manifest,payloads} = positions.read(dir,index)
      assert.equal(index.revision,seed)
      assert.equal(manifest.frameNumber,seed)
      assert.deepEqual(payloads,moment(seed,build).payloads)
    }
    function committed(reply, sequence) {
      assert.deepEqual(reply.result,{outcome:'committed',session,branch:0,sequence,revision:sequence,cleanup:'complete'})
      assert.equal(reply.status.uncertain,false)
      verifyFrame(selected().current,sequence)
    }
    committed(await send(1),1)
    assert.deepEqual(events,['generation','game.json','flush game.json'])
    const original = selected().current
    const old = readPrivate(primary,limits.index)
    const passive = openWindowsFile(primary,'read')
    committed(await send(2),2)
    const rotation = ['game.previous.json','game.json','flush game.previous.json','flush game.json']
    assert.deepEqual(events,['generation',...rotation])
    assert.deepEqual(passive.read(Buffer.alloc(old.length)),old)
    assert.throws(() => passive.check(),{code:'ESTALE'})
    passive.close()
    assert.deepEqual(selected().previous,original)

    // A writable open conflicts with WIN13's replace-target share mask.
    const before = selected()
    const busy = openWindowsFile(fallback,'sync')
    const blocked = await send(3)
    busy.close()
    assert.deepEqual(events,['generation'])
    assert.equal(blocked.error,'EBUSY')
    assert.equal(blocked.result,undefined)
    assert.equal(blocked.status.failed,true)
    assert.equal(blocked.status.uncertain,false)
    assert.equal(blocked.status.revision,2)
    assert.ok(sessionBusy(game,store))
    assert.deepEqual(selected(),before)
    committed(await send(3,'retry'),3)
    assert.deepEqual(events,rotation)
    assert.deepEqual(selected().previous,before.current)
    verifyFrame(original,1)

    committed(await send(4),4)
    assert.deepEqual(events,['generation',...rotation,'retire'])
    verifyFrame(before.current,2)

    failFlush = true
    const uncertain = await send(5)
    assert.deepEqual(events,['generation',...rotation.slice(0,-1),'failed flush EIO'])
    assert.equal(uncertain.error,'EUNCERTAIN')
    assert.equal(uncertain.result,undefined)
    assert.equal(uncertain.status.uncertain,true)
    assert.equal(uncertain.status.failed,true)
    assert.equal(uncertain.status.revision,4)
    assert.ok(sessionBusy(game,store))
    verifyFrame(selected().current,5)
    verifyFrame(selected().previous,4)
    verifyFrame(before.current,2)
    const closed = once(port1,'close')
    // A close listener alone does not keep this standalone process alive.
    port1.ref()
    port1.postMessage({op:'release',request:{abandon:true}})
    await closed
    assert.equal(sessionBusy(game,store),false)
    console.log('Windows checkpoint passed')
  `))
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
  const options = {cwd,env,encoding:'utf8',timeout:30000,stdio:'pipe'}
  if (!recovery) {
    const output = execFileSync(exe,[],options)
    assert.match(output,/Windows publication passed/)
    assert.match(output,/Windows checkpoint passed/)
    return
  }
  for (const point of ['generation','previous','primary','load']) {
    assert.throws(() => execFileSync(exe,[point,'cut'],options),{status:73})
    assert.equal(fs.readFileSync(join(cwd,point+'.marker'),'utf8'),point)
    const output = execFileSync(exe,[point,'reopen'],options)
    assert.ok(output.includes('Recovered '+point))
    console.log(output.trim())
  }
  assert.match(execFileSync(exe,['receipt'],options),/Lost receipt confirmed once/)
  assert.equal(fs.readFileSync(join(cwd,'receipt.marker'),'utf8'),'detach 3')
}

function recoveryController() {
  return `
    import fs from 'node:fs'
    import {checksum} from './src/contracts/records.mjs'
    import {writerLease} from './src/data/upgrade/lease.mjs'
    import {verifyCurrentFormat} from './src/data/upgrade/replay.mjs'
    import {indexV2Codec} from './src/data/storage/schema.mjs'
    import {slotServiceV2} from './src/data/storage/slot-service.mjs'
    import {checkpointService,slotCommandsV2} from './src/runtime/checkpoints.mjs'

    const [stage,action] = process.argv.slice(2)
    assert.ok(['generation','previous','primary','load','receipt'].includes(stage))
    const journal = join(dir,'transition.json')
    const positions = positionReader(build)
    const pair = () => inspectIndexesV2(dir,game)
    let frameNumber = 1, drop = false, lost
    const timing = () => ({paused:true,frameNumber,activeMs:frameNumber*5000})
    const player = {describe:() => ({snapshots:true,build}),capture:() => moment(frameNumber,build)}
    const owner = {openWriter:openCurrentWriter,reopen:root => writerLease(root,{verify:verifyCurrentFormat})}
    function open() {
      return checkpointService(player,{root:store,game,session,launch(options) {
        const {port1,port2} = new MessageChannel()
        port1.once('close',() => port1.emit('exit',0))
        port1.terminate = () => port1.close()
        // Keep the worker's publication proof. Lose only the committed reply.
        const post = port2.postMessage.bind(port2)
        port2.postMessage = (message,...args) => {
          if (drop && message.result?.outcome === 'committed') {
            drop = false
            lost = message.result
            writeNew(store+'.marker',Buffer.from('detach '+lost.revision))
            port1.postMessage({op:'release',request:{abandon:true}})
          } else post(message,...args)
        }
        void runStorageWorkerV2(port2,options,systems,owner,undefined,slotServiceV2)
        return port1
      },trials:{close() {},run({ticket,input}) {
        return {ticket,result:{verified:true,restored:checksum(input.payloads.state),snapshot:input}}
      }}})
    }
    function check(position,seed) {
      assert.equal(position.frameNumber,seed)
      assert.deepEqual(position.snapshot.payloads,moment(seed,build).payloads)
    }
    if (action === 'reopen') assert.equal(fs.existsSync(journal),stage === 'load')
    const saves = await open()
    const slots = slotCommandsV2(saves,{rom,paused:() => ({player,timing:timing()}),park() {},
      present(picture) {
        const pending = {...picture,action:'frame',kind:'first',epoch:1,paneRevision:1,geometry:1,sequence:1,ticket:1}
        return {pending,receipt:{...pending,columns:80,rows:24,tiny:false,accepts:true,submitted:true}}
      },
      reopen(position) {
        check(position,position.frameNumber)
        frameNumber = position.frameNumber
        return player
      }})
    async function slot(action,number) {
      const {stamp,revision} = await slots({action:'read'})
      return (await slots({action,number,stamp,revision,confirmed:action})).status
    }
    if (action === 'reopen') {
      const expected = stage === 'primary' ? 3 : stage === 'load' ? 4 : 2
      check(saves.takeResume(),expected)
      const {current,previous} = pair()
      assert.equal(current.revision,stage === 'load' ? 5 : expected)
      assert.equal(previous.revision,stage === 'load' ? 4 : stage === 'generation' ? 1 : 2)
      if (stage === 'previous') assert.deepEqual(current,previous)
      assert.equal(fs.existsSync(journal),false)
      if (stage === 'load') {
        assert.deepEqual(current.automatic.ref,current.slots[3].ref)
        assert.deepEqual(current.undo,previous.automatic.ref)
        frameNumber = expected
        assert.equal(await slot('undo'),'completed')
        assert.equal(frameNumber,3)
        const list = await slots({action:'read'})
        assert.equal(list.undo,null)
        assert.equal(list.slots.length,4)
        assert.equal(list.slots[3].frameNumber,4)
        assert.equal(list.autosaves[0].frameNumber,2)
        assert.deepEqual(pair().current.automatic.ref,current.undo)
      }
      await saves.close()
      console.log('Recovered '+stage+' at frame '+expected)
    } else {
      await saves.save('manual',timing())
      frameNumber = 2
      await saves.save('autosave',timing())
      const base = pair()
      frameNumber = 3
      if (action === 'cut') {
        let loading = false
        globalThis.promoted = target => {
          if (target === journal) loading = true
          const event = target === primary ? (loading ? 'load' : 'primary') : target === fallback ? 'previous' :
            dirname(target) === join(dir,'generations') ? 'generation' : null
          if (event !== stage) return
          writeNew(store+'.marker',Buffer.from(event))
          process.exit(73)
        }
        if (stage === 'load') {
          frameNumber = 4
          assert.equal(await slot('save',4),'committed')
          frameNumber = 3
          await slot('load',4)
        } else await saves.save('manual',timing())
        assert.fail('Missed interruption '+stage)
      }

      assert.equal(stage,'receipt')
      const busy = openWindowsFile(fallback,'sync')
      try { await assert.rejects(saves.detach(timing()),{code:'EBUSY'}) }
      finally { busy.close() }
      assert.equal(saves.status().recovery.reason,'save-failed')
      assert.ok(sessionBusy(game,store))
      assert.deepEqual(pair(),base)
      await assert.rejects(saves.save('manual',timing()),{code:'EORDER'})
      const retry = () => saves.recover('retry',timing())
      drop = true
      await assert.rejects(retry(),{code:'EWORKER'})
      assert.equal(lost.revision,3)
      assert.equal(saves.status().recovery.reason,'uncertain')
      const committed = pair()
      assert.deepEqual(committed.previous,base.current)
      assert.deepEqual(positions.read(dir,committed.current).payloads,moment(3,build).payloads)
      const events = []
      globalThis.promoted = target => events.push(target)
      globalThis.flushed = file => { if (dirname(file) === dir) events.push(file) }
      globalThis.accessMode = (file,mode) => file === primary && mode === 'sync' ? 'read' : mode
      globalThis.flushError = (file,code) => events.push([file,code])
      await assert.rejects(retry())
      assert.deepEqual(events,[fallback,[primary,'EIO']])
      assert.equal(saves.status().recovery.reason,'uncertain')
      assert.deepEqual(pair(),committed)
      delete globalThis.accessMode
      events.length = 0
      const receipt = await retry()
      assert.deepEqual(events,[fallback,primary])
      assert.deepEqual(receipt,{outcome:'committed',session,branch:0,sequence:lost.sequence,revision:3})
      assert.ok(sessionBusy(game,store))
      await assert.rejects(retry(),{code:'EORDER'})
      assert.deepEqual(pair(),committed)
      await saves.close()
      assert.equal(sessionBusy(game,store),false)

      // Both records decode, but the same revision names two different positions.
      fs.writeFileSync(fallback,indexV2Codec.encode({...base.current,revision:3}))
      const evidence = () => [primary,fallback].map(path => readWindowsRecord(path,limits.index))
      const before = evidence()
      await assert.rejects(open(),{code:'ERECOVERY'})
      assert.deepEqual(evidence(),before)
      console.log('Lost receipt confirmed once')
    }
  `
}

test('v2 interrupts every sync and rename on the first three saves', checkV2Crashes)

function setup(t, schedule) {
  const f = storageFixture(t)
  const lock = lockGame(game, f.dir)
  t.after(() => lock.close({abandon: true}))
  const writer = saveWriter(lock, {schedule})
  const request = (kind, sequence, snapshot = capture(sequence)) =>
    ({...writer.status(), kind, sequence, snapshot})
  const submit = (...args) => writer.submit(request(...args))
  const latest = () => {
    const ref = initializeIndex(lock).histories[0].current
    return readGeneration(lock, ref)
  }
  return {lock, writer, request, submit, latest}
}

test('one active save and only the most recent pending autosave survive a long stall', async t => {
  const gate = Promise.withResolvers()
  const started = []
  const {writer, submit, latest} = setup(t, n => {
    started.push(n)
    if (n === 1) return gate.promise
  })
  const first = submit('autosave', 1)
  const autos = []
  for (let n = 2; n < 40; ++n) autos.push(submit('autosave', n))
  const final = capture(40)
  const last = submit('autosave', 40, final)
  final.payloads.frame.fill(0)
  final.build.abi = 19
  assert.equal(writer.status().active, 'autosave')
  assert.equal(writer.status().pending, 'autosave')
  assert.deepEqual(started, [1])
  for (const p of autos) assert.equal((await p).outcome, 'superseded')
  gate.resolve()
  assert.equal((await first).revision, 1)
  assert.equal((await last).revision, 2)
  assert.deepEqual(started, [1, 40])
  assert.deepEqual(latest().payloads, capture(40).payloads)
  assert.equal(writer.status().pending, null)
})

for (const kind of ['manual', 'detach', 'switch']) {
  test(kind + ' supersedes an older pending save and drains the active write', async t => {
    const gates = [Promise.withResolvers(), Promise.withResolvers()]
    const order = []
    const {writer, submit, latest} = setup(t, n => {
      order.push(n)
      return gates[n === 1 ? 0 : 1].promise
    })
    const first = submit('autosave', 1)
    const stale = submit('autosave', 2)
    const final = submit(kind, 3)
    assert.equal((await stale).outcome, 'superseded')
    assert.throws(() => submit('autosave', 4), /explicit/)
    assert.throws(() => submit('manual', 5), /explicit/)
    gates[1].resolve()
    assert.deepEqual(order, [1])
    gates[0].resolve()
    assert.equal((await first).sequence, 1)
    const result = await final
    assert.deepEqual(order, [1, 3])
    assert.equal(result.revision, 2)
    assert.equal(result.outcome, 'committed')
    assert.deepEqual(latest().payloads, capture(3).payloads)
    if (kind === 'manual') assert.equal((await submit('autosave', 6)).revision, 3)
    else assert.throws(() => submit('autosave', 6), /closed/)
  })
}

test('draining before a new branch rejects late requests even when they have larger numbers', async t => {
  const gate = Promise.withResolvers()
  const {writer, submit, request, lock, latest} = setup(t, () => gate.promise)
  const first = submit('autosave', 1)
  const pending = submit('autosave', 2)
  const barrier = submit('barrier', 3, null)
  assert.equal((await pending).outcome, 'superseded')
  assert.throws(() => writer.resumeBranch({}), /Stale/)
  gate.resolve()
  await first
  const receipt = await barrier
  assert.equal(receipt.outcome, 'drained')
  assert.throws(() => submit('autosave', 4), /paused/)
  const before = initializeIndex(lock)
  const ref = stageGeneration(lock, capture(50))
  publishIndex(lock, before, checkpointIndex(before, build, ref))
  const old = request('autosave', 100)
  const status = writer.resumeBranch(receipt)
  assert.equal(status.branch, 1)
  assert.equal(status.revision, 2)
  assert.throws(() => writer.resumeBranch(receipt), /Stale/)
  assert.throws(() => writer.submit({...old, revision: 2}), /stale/)
  assert.throws(() => writer.submit({...old, branch: 1}), /stale/)
  assert.throws(() => writer.submit({...request('autosave', 4), session: 'expired'}), /stale/)
  assert.throws(() => submit('autosave', 3), /stale/)
  assert.deepEqual(latest().payloads, capture(50).payloads)
  await submit('manual', 5)
  assert.deepEqual(latest().payloads, capture(5).payloads)
})

test('an unexpected revision while delayed cannot overwrite an independent save', async t => {
  const {writer, lock, submit, latest} = setup(t)
  const pending = submit('autosave', 1)
  const base = initializeIndex(lock)
  const ref = stageGeneration(lock, capture(9))
  publishIndex(lock, base, checkpointIndex(base, build, ref))
  await assert.rejects(pending, /revision changed/)
  assert.equal(writer.status().failed, true)
  assert.deepEqual(latest().payloads, capture(9).payloads)
  assert.throws(() => submit('autosave', 2), /paused/)
})

test('a failed detach needs an explicit retry and acknowledges the same frame only once', async t => {
  const {writer, lock, submit, latest} = setup(t)
  const sync = fs.fsyncSync
  let attempts = 0
  const hook = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && classifyIndexes(lock).uncertain) {
      ++attempts
      throw Error('disk unavailable')
    }
    sync(fd)
  })
  const frame = capture(8)
  await assert.rejects(submit('detach', 1, frame), /disk unavailable/)
  frame.payloads.battery.fill(0)
  assert.equal(writer.status().closed, false)
  assert.equal(writer.status().failed, true)
  assert.equal(writer.status().revision, 0)
  assert.throws(() => submit('detach', 2), /paused/)
  assert.equal(attempts, 1)
  hook.mock.restore()
  const result = await writer.retry()
  assert.equal(result.sequence, 1)
  assert.equal(result.revision, 1)
  assert.equal(writer.status().closed, true)
  assert.throws(() => writer.retry(), /No failed save/)
  assert.deepEqual(latest().payloads, capture(8).payloads)
})

test('a failed active write halts the queue and reports a pending explicit command once', async t => {
  let attempts = 0
  const {writer, submit, latest} = setup(t, async () => {
    if (++attempts === 1) throw Error('storage unavailable')
  })
  const active = submit('autosave', 1)
  const explicit = submit('manual', 2)
  await Promise.all([assert.rejects(active, /storage unavailable/), assert.rejects(explicit, /Earlier save/)])
  assert.equal(writer.status().pending, null)
  assert.equal(attempts, 1)
  await writer.retry()
  assert.deepEqual(latest().payloads, capture(1).payloads)
  assert.equal((await submit('manual', 3)).revision, 2)
})

import {join} from 'node:path'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {measurements} from '../../../src/runtime/metrics.mjs'
import {gameRunner} from '../../../src/runtime/runner.mjs'
import {testConsole, simulated} from '../../fixtures/console.mjs'
import {keypadRom} from '../../fixtures/keypad.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {exportSave, readBackup} from '../../../src/data/storage/portable.mjs'

async function slowStorage(t, fail = false) {
  const f = storageFixture(t)
  const rom = keypadRom()
  const identity = {system: 'gba', digest: checksum(rom)}
  const player = mgba.open(rom)
  t.after(() => player.close())
  const gate = new Int32Array(new SharedArrayBuffer(8)), errors = []
  const metrics = measurements()
  const service = await checkpointService(player, {session: 'scripted', root: f.dir, game: identity, metrics,
    onFailure: error => errors.push(error),
    launch: data => new Worker(new URL('../../fixtures/slow-checkpoint.mjs', import.meta.url),
      {workerData: {...data, gate: gate.buffer, fail}})})
  function release(n) {
    Atomics.store(gate, 1, n)
    Atomics.notify(gate, 1)
  }
  async function waiting(n) {
    const current = Atomics.load(gate, 0)
    if (current < n) await Atomics.waitAsync(gate, 0, current, 5000).value
    assert.equal(Atomics.load(gate, 0), n)
  }
  t.after(async () => { release(2); await service.close({abandon: true}) })
  const runner = gameRunner(player, {now: () => 0})
  runner.setSpeed(4)
  return {f, identity, service, player, waiting, release, runner, errors, metrics}
}

test('compression and flush stalls never block 4×, explicit saves supersede the pending autosave', async t => {
  const {f, identity, service, player, waiting, release, runner, metrics} = await slowStorage(t)
  let last
  async function play(from, through) {
    for (let n = from; n <= through; ++n) {
      const progress = await runner.advance(n * 1000)
      assert.equal(progress.activeMs, n * 1000)
      assert.equal(progress.frameNumber, Math.floor(n * 4 * player.describe().fps))
      const op = service.automatic(progress)
      assert.equal(!!op, n % 5 === 0)
      if (op) last = op
    }
  }
  await play(1, 5)
  const first = last
  await waiting(1)
  assert.throws(() => lockGame(identity, f.dir), {code: 'EBUSY'})
  await play(6, 10)
  const second = last
  release(1)
  await waiting(2)
  await play(11, 15)
  assert.equal((await second).outcome, 'superseded')
  assert.equal(service.status().active, 'autosave')
  assert.equal(service.status().pending, 'autosave')
  await play(16, 16)
  const exact = player.capture()
  const final = service.save('detach', runner.status())
  assert.equal((await last).outcome, 'superseded')
  assert.equal(service.status().pending, 'detach')
  await assert.rejects(service.save('autosave', runner.status()), {code: 'EORDER'})
  release(2)
  assert.equal((await first).revision, 1)
  assert.equal((await final).revision, 2)
  assert.equal(metrics.report().saves.peakPending, 1)
  assert.equal(metrics.report().saves.replaced, 2)
  assert.equal(metrics.report().saves.committed.count, 2)
  assert.equal(await service.close(), 0)
  const lock = lockGame(identity, f.dir)
  t.after(() => lock.close())
  const history = initializeIndex(lock).histories[0]
  assert.equal(readGeneration(lock, history.previous).manifest.activeMs, 5000)
  const {manifest, payloads} = readGeneration(lock, history.current)
  assert.equal(manifest.activeMs, 16000)
  assert.equal(manifest.payloads.state.encoding, 'deflate')
  assert.equal(manifest.payloads.battery.encoding, 'raw')
  assert.deepEqual(payloads, exact.payloads)
  const copy = exportSave(lock, history.current, join(f.root, 'export'), 'checkpoint')
  assert.deepEqual(readBackup(copy.destination).payloads, exact.payloads)
  const path = join(lock.dir, 'generations', history.current.id, 'state.bin')
  const packed = fs.readFileSync(path)
  packed[packed.length - 1] ^= 128
  fs.writeFileSync(path, packed)
  assert.throws(() => readGeneration(lock, history.current), /payload/)
})

test('a worker error freezes admission until explicit retry, with a fresh branch after a barrier', async t => {
  const {service, runner, errors, release, waiting} = await slowStorage(t, true)
  const timing = await runner.advance(100)
  const operation = service.automatic(timing, true)
  await waiting(1)
  release(2)
  await assert.rejects(operation, {code: 'ENOSPC'})
  for (let i = 1; i < 10; ++i) assert.equal(service.automatic({activeMs: i * 5000}), undefined)
  assert.equal(errors.length, 1)
  assert.equal(service.status().sequence, 1)
  assert.equal((await service.retry()).outcome, 'committed')
  const barrier = await service.save('barrier')
  assert.equal(barrier.outcome, 'drained')
  await assert.rejects(service.save('autosave', timing), {code: 'EORDER'})
  assert.throws(() => service.resumeBranch({...barrier, branch: 10}, timing), {code: 'EORDER'})
  assert.equal((await service.resumeBranch(barrier, timing)).branch, 1)
  assert.throws(() => service.resumeBranch(barrier, timing), {code: 'EORDER'})
  assert.equal((await service.save('detach', timing)).branch, 1)
  await service.close()
})

test('the test console plays beyond five seconds and exits without a worker or serialization', async () => {
  const {adapter, stats} = testConsole()
  const player = adapter.open(simulated.probe('fixture.sim').rom)
  try {
    const service = await checkpointService(player, {launch: () => assert.fail('unexpected worker')})
    assert.equal(service, null)
    const runner = gameRunner(player, {now: () => 0})
    for (let i = 1; i <= 6; ++i) {
      const status = await runner.advance(i * 1000)
      service?.automatic(status)
    }
    service?.automatic(runner.pause(6000), true)
    await service?.save('detach', runner.status())
    assert.equal(stats.steps, 360)
    assert.equal(stats.serializationAttempts, 0)
  } finally { player.close() }
})

test('compression rejects trailing bytes, truncated data, wrong decoded hashes and expansion over the declared length', async () => {
  const {deflateRawSync} = await import('node:zlib')
  const {decodePart} = await import('../../../src/data/storage/read.mjs')
  const raw = capture(7).payloads.state
  const encoded = deflateRawSync(raw)
  const record = manifest()
  const decode = (stored, fields) => {
    record.payloads.state = {hash: checksum(raw), encoding: 'deflate',
      stored: stored.length, storedHash: checksum(stored), decoded: raw.length, ...fields}
    return decodePart(stored, record, 'state')
  }
  assert.deepEqual(decode(encoded), raw)
  assert.throws(() => decode(Buffer.concat([encoded, Buffer.from([0])])))
  assert.throws(() => decode(encoded.subarray(0, -1)))
  assert.throws(() => decode(encoded, {hash: '0'.repeat(64)}))
  assert.throws(() => decode(encoded, {decoded: raw.length - 1}))
  assert.throws(() => decode(deflateRawSync(Buffer.alloc(raw.length + 1))), {code: 'ERR_BUFFER_TOO_LARGE'})
})

test('resuming an older or newer timeline resets the five-second deadline only after admission', async t => {
  const {service, runner, release} = await slowStorage(t)
  release(2)
  const timing = await runner.advance(100)
  for (const activeMs of [60000, 10000, 99000]) {
    const barrier = await service.save('barrier')
    const previous = service.status().nextSave
    const resume = service.resumeBranch(barrier, {activeMs})
    assert.equal(service.status().nextSave, previous)
    await resume
    assert.equal(service.status().nextSave, activeMs + 5000)
    assert.equal(service.automatic({...timing, activeMs: activeMs + 4999}), undefined)
    assert.equal((await service.automatic({...timing, activeMs: activeMs + 5000})).outcome, 'committed')
  }
  await service.close()
})

test('retry commits the frozen frame even when the failed autosave was older', async t => {
  const {f, identity, service, player, waiting, release, runner} = await slowStorage(t, true)
  const earlier = service.automatic(await runner.advance(100), true)
  await waiting(1)
  await runner.advance(600)
  runner.pause()
  const frozen = runner.status(), expected = player.capture()
  release(2)
  await assert.rejects(earlier, {code:'ENOSPC'})
  assert.equal((await service.recover('retry', frozen)).outcome, 'committed')
  assert.equal(service.status().nextSave, frozen.activeMs + 5000)
  await service.close()
  const lock = lockGame(identity, f.dir)
  try {
    const saved = readGeneration(lock, initializeIndex(lock).histories[0].current)
    assert.equal(saved.manifest.frameNumber, frozen.frameNumber)
    assert.equal(saved.manifest.activeMs, frozen.activeMs)
    assert.deepEqual(saved.payloads, expected.payloads)
  } finally { lock.close() }
})

function moment(seed, target = expectedBuild) {
  const shot = savedMoment(target, seed, {clock:true})
  shot.payloads.clock.writeBigInt64LE(BigInt(seed), 4)
  return {...shot, game}
}

function storeV2(t) {
  const {dir} = storageFixture(t)
  const lock = lockGame(game, dir)
  t.after(() => lock.close({abandon:true}))
  const positions = positionReader(expectedBuild)
  const open = (reader = positions) => saveWriterV2(lock, {positions:reader, compress:true})
  return {lock, positions, open, current:() => ownedIndexesV2(lock).current}
}

function submitV2(writer, snapshot, kind = 'autosave') {
  const status = writer.status()
  return writer.submit({...status, kind, sequence:status.sequence + 1, snapshot})
}

test('v2 follows the last active position across builds, returning builds and metadata updates', async t => {
  const {lock, open, current} = storeV2(t)
  const other = {...expectedBuild, revision:'alternate-test-build'}
  const sources = () => [expectedBuild, other].map(build => ({fingerprint:fingerprintId(build), loader:'gba-v11'}))
  const write = async (build, seed) => {
    const reader = positionReader(build, sources)
    const writer = open(reader)
    const shot = moment(seed, build)
    const receipt = await submitV2(writer, shot, 'detach')
    assert.equal(receipt.revision, current().revision)
    const saved = reader.read(lock.dir, current())
    assert.deepEqual(saved.payloads, shot.payloads)
    assert.equal(saved.manifest.frameNumber, seed)
    return current()
  }
  const first = await write(expectedBuild, 70)
  const second = await write(other, 7)
  assert.throws(() => open(), {code:'EINCOMPATIBLE'})
  assert.deepEqual(second.fallback, first.automatic)
  assert.equal(readGeneration(lock, second.automatic.ref).manifest.parent, first.automatic.ref.id)
  const third = await write(expectedBuild, 8)
  assert.deepEqual(third.fallback, second.automatic)
  assert.deepEqual(third.histories[0].previous, first.automatic.ref)
  assert.equal(readGeneration(lock, third.automatic.ref).manifest.parent, second.automatic.ref.id)
  const edited = {...third, revision:third.revision + 1,
    activity:{playedAt:42, path:'/unlisted.gba', order:2, visibility:0}}
  assert.throws(() => publishIndexV2(lock, third, {...edited, automatic:second.automatic}))
  assert.throws(() => publishIndexV2(lock, third, {...edited, fallback:first.automatic}))
  publishIndexV2(lock, third, edited)
  assert.deepEqual(current(), edited)
  const last = await write(expectedBuild, 9)
  assert.deepEqual(last.fallback, third.automatic)
  assert.deepEqual(last.activity, edited.activity)
  assert.deepEqual(last.histories[1], second.histories[1])
})

test('v2 rejects invalid memory, clocks and destination builds before staging', async t => {
  const {open, current, lock} = storeV2(t)
  const writer = open()
  for (const options of [{badMemory:true}, {clock:true, badClock:true}]) {
    assert.throws(() => submitV2(writer, savedMoment(expectedBuild, 1, options)))
  }
  assert.throws(() => submitV2(writer, moment(1, {...expectedBuild, abi:6})), {code:'EINCOMPATIBLE'})
  assert.equal(current().revision, 0)
  assert.ok(!fs.existsSync(join(lock.dir, 'generations')))
  await submitV2(writer, savedMoment(expectedBuild, 1, {noBattery:true}))
  assert.deepEqual(Object.keys(readGeneration(lock, current().automatic.ref).payloads).sort(), ['frame', 'state'])
})

for (const cut of ['payload', 'fallback', 'primary', 'confirm']) {
  test('v2 retries the identical frozen frame after ENOSPC at ' + cut, async t => {
    const {lock, open, current, positions} = storeV2(t)
    const writer = open()
    await submitV2(writer, moment(1))
    await submitV2(writer, moment(2))
    const before = current()
    const frozen = moment(3)
    const {writeFileSync, fsyncSync} = fs
    const full = () => { throw Object.assign(Error('Disk full'), {code:'ENOSPC'}) }
    let writes = 0, directories = 0
    const inject = cut === 'confirm' ? t.mock.method(fs, 'fsyncSync', fd => {
      if (fs.fstatSync(fd).isDirectory() && classifyIndexesV2(lock).uncertain && ++directories === 2) full()
      return fsyncSync(fd)
    }) : t.mock.method(fs, 'writeFileSync', (fd, bytes) => {
      const publishing = classifyIndexesV2(lock).uncertain
      if (publishing ? ++writes === (cut === 'primary' ? 2 : 1) : cut === 'payload') full()
      return writeFileSync(fd, bytes)
    })
    await assert.rejects(submitV2(writer, frozen, 'detach'), {code:'ENOSPC'})
    inject.mock.restore()
    assert.equal(writer.status().closed, false)
    assert.equal(writer.status().revision, 2)
    assert.equal(writer.status().failed, true)
    if (cut === 'payload') assert.deepEqual(current(), before)
    else assert.equal(inspectRecoveryV2(lock, positions).reason, 'uncertain')
    for (const bytes of Object.values(frozen.payloads)) bytes.fill(0)
    frozen.frameNumber = 77
    const reply = await writer.retry()
    assert.equal(reply.revision, 3)
    assert.equal(reply.outcome, 'committed')
    assert.equal(writer.status().closed, true)
    assert.throws(() => writer.retry())
    assert.deepEqual(ownedIndexesV2(lock).previous, before)
    const data = positions.read(lock.dir, current())
    assert.equal(data.manifest.frameNumber, 3)
    assert.deepEqual(data.payloads, moment(3).payloads)
  })
}

test('v2 never rewinds silently after damage to a payload or one or both indexes', async t => {
  const {lock, open, current, positions} = storeV2(t)
  const writer = open()
  await submitV2(writer, moment(1))
  await submitV2(writer, moment(2))
  const {automatic, fallback} = current()
  const stop = () => {
    const report = inspectRecoveryV2(lock, positions)
    assert.equal(report.reason, 'damaged-checkpoint')
    assert.ok(!report.checkpoint)
    assert.throws(() => open())
    assert.deepEqual(readGeneration(lock, fallback.ref).payloads, moment(1).payloads)
  }
  for (const file of Object.values(filenames)) {
    const path = join(lock.dir, 'generations', automatic.ref.id, file)
    const original = fs.readFileSync(path)
    fs.writeFileSync(path, original.subarray(1))
    stop()
    fs.writeFileSync(path, original)
  }
  for (const name of ['game.json', 'game.previous.json']) {
    fs.writeFileSync(join(lock.dir, name), 'damaged')
    stop()
    assert.equal(fs.readFileSync(join(lock.dir, name), 'utf8'), 'damaged')
  }
})

test('v2 worker confirms detach, reopens the same raw position and rejects v1 commands', async t => {
  const {dir:root} = storageFixture(t)
  const options = {root, game, build:expectedBuild, identity:boundaryIdentity(game, expectedBuild), session:'worker'}
  async function connect() {
    const {port1, port2} = new MessageChannel()
    t.after(() => { port1.close(); port2.close() })
    const receive = () => once(port1, 'message').then(([message]) => message)
    const ready = receive()
    await runStorageWorkerV2(port2, options,legacyRegistry)
    const info = await ready
    assert.equal(info.ready, true)
    const send = (op, request) => {
      const reply = receive()
      port1.postMessage({id:1, op, request})
      return reply
    }
    const close = async () => {
      const released = once(port1, 'close')
      port1.postMessage({op:'release', request:{abandon:false}})
      await released
    }
    return {info, send, close}
  }
  const first = await connect()
  const shot = moment(34)
  const reply = await first.send('submit', {...first.info.status, sequence:1, kind:'detach', snapshot:shot})
  assert.equal(reply.result.outcome, 'committed')
  await first.close()
  const second = await connect()
  assert.equal(second.info.resume.frameNumber, 34)
  for (const [key, bytes] of Object.entries(shot.payloads))
    assert.deepEqual(Buffer.from(second.info.resume.snapshot.payloads[key]), bytes)
  assert.equal((await second.send('slots', {})).error, 'ESAVE')
  await second.close()
})

test('v2 a retry cannot acknowledge an unrelated publication on the same lock', async t => {
  const {lock, open, current} = storeV2(t)
  const writer = open()
  await submitV2(writer, moment(1))
  const base = current()
  const {fsyncSync} = fs
  const stall = () => t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && classifyIndexesV2(lock).uncertain)
      throw Error('sync interrupted')
    return fsyncSync(fd)
  })
  const first = stall()
  await assert.rejects(submitV2(writer, moment(2), 'detach'), /sync interrupted/)
  first.mock.restore()
  const {retryPublication} = await import('../../../src/data/storage/index.mjs')
  const confirmed = retryPublication(lock)
  assert.equal(confirmed.revision, base.revision + 1)
  const later = stall()
  assert.throws(() => publishIndexV2(lock, confirmed, {...confirmed, revision:3,
    activity:{playedAt:101, path:'/other.gba', order:1, visibility:1}}), /sync interrupted/)
  later.mock.restore()
  await assert.rejects(writer.retry(), /Different save pending/)
  assert.equal(writer.status().closed, false)
  assert.equal(classifyIndexesV2(lock).uncertain, true)
})

// Keep the command IDs real and vary just the worker receipt.
async function delayedWorker(t) {
  const session = 'scripted', sent = [], errors = []
  const worker = new EventEmitter()
  const initial = {session, branch:0, revision:4, sequence:0}
  const send = message => worker.emit('message',message)
  worker.postMessage = job => {
    if (job.op === 'release') worker.emit('exit',0)
    else sent.push(job)
  }
  worker.terminate = () => worker.emit('exit',1)
  const player = {describe:() => ({snapshots:true,build}), capture}
  const service = await checkpointService(player,{session,game,onFailure:error => errors.push(error),
    launch({identity}) {
      queueMicrotask(() => send({ready:true,identity,status:initial}))
      return worker
    }})
  t.after(() => service.close({abandon:true}))
  return {service,initial,send,sent,errors}
}

test('queued manual work cannot inherit the branch of a stale autosave reply', async t => {
  for (const problem of ['branch','revision','sequence','error']) {
    const {service,initial,send,sent,errors} = await delayedWorker(t)
    const timing = {activeMs:5000,frameNumber:299}
    const auto = service.automatic(timing)
    const later = service.save('manual',timing)
    assert.equal(sent.length,1)
    const status = {...initial,revision:5,sequence:1}
    const result = {...status,outcome:'committed'}
    const failures = Promise.all([auto,later].map(job => assert.rejects(job,{code:'ESTALE'})))
    if (problem === 'error') send({id:sent[0].id,status:{...initial,branch:3},error:'ENOSPC'})
    else send({id:sent[0].id,result,status:{...status,[problem]:7}})
    await failures
    assert.equal(service.status().branch,0)
    assert.equal(service.status().revision,4)
    assert.equal(service.status().recovery.reason,'uncertain')
    assert.equal(service.status().pending,null)
    assert.equal(sent.length,1)
    assert.equal(errors.length,1)
  }
})

test('an old branch cannot reopen the writer after a barrier', async t => {
  const {service,initial,send,sent} = await delayedWorker(t)
  const waiting = service.save('barrier')
  const status = {...initial,sequence:1,paused:true}
  send({id:sent[0].id,status,result:{...status,outcome:'drained'}})
  const resume = service.resumeBranch(await waiting,{activeMs:200})
  const old = {...status,paused:false}
  send({id:sent[1].id,status:old,result:old})
  await assert.rejects(resume,{code:'ESTALE'})
  assert.equal(service.status().paused,true)
  assert.equal(service.status().nextSave,5000)
})

test('two slot commands waiting for the same manual save acquire the worker in order', async t => {
  const {service,initial,send,sent} = await delayedWorker(t)
  const first = service.save('manual',{activeMs:200,frameNumber:12})
  const one = service.slots({action:'read'})
  const two = service.slots({action:'read'})
  assert.deepEqual(sent.map(job => job.op),['submit'])
  const status = {...initial,revision:5,sequence:1}
  send({id:sent[0].id,result:{...status,outcome:'committed'},status})
  await first
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(sent.map(job => job.op),['submit','slots'])
  send({id:sent[1].id,status,result:1})
  assert.equal(await one,1)
  assert.equal(sent.length,3)
  send({id:sent[1].id,status,result:'duplicate'})
  send({id:sent[2].id,status,result:2})
  assert.equal(await two,2)
  assert.equal(service.status().active,null)
})
