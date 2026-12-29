import {openRunner} from '../../fixtures/legacy-runner.mjs'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {EventEmitter} from 'node:events'
import {PassThrough} from 'node:stream'
import {Worker} from 'node:worker_threads'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {candidateBuild} from '../../../src/systems/mgba/compat.mjs'
import {gba} from '../../../src/systems/profile.mjs'
import {indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {savedMoment} from '../../fixtures/records.mjs'
import {shortcutWarning, supervise} from '../../../src/app/supervisor.mjs'
import {saveFault, storageFixture} from '../../fixtures/storage.mjs'
import {playerServices} from '../../../src/app/app.mjs'
import {openVerified} from '../../../src/app/controller.mjs'
import {keypadRom, keypadLog} from '../../fixtures/keypad.mjs'
import {parseCommand} from '../../../src/app/cli.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {readBackup} from '../../../src/data/storage/portable.mjs'
import {peekCatalog, peekCatalogV2} from '../../../src/data/library/catalog.mjs'
import {initializeIndex, inspectIndexesV2} from '../../../src/data/storage/index.mjs'
import {readGeneration} from '../../../src/data/storage/generation.mjs'

for (const mode of ['stage','sync']) test('installed player retries a failed detach once and restores the exact frame and SRAM: '+mode,
  {timeout:15000}, async t => {
    const f = storageFixture(t)
    const root = fs.realpathSync(f.dir), path = join(f.root,'Input.gba')
    const rom = keypadRom({animate:true})
    fs.writeFileSync(path,rom)
    const fail = saveFault(t,root)
    const {pages,openRunner} = await playerServices()
    let pixels
    async function open(args) {
      const result = await openVerified(parseCommand(args),{root,resolve:pages.resolve,openRunner,
        scripted:true,audioSink:'silent',pane:{epoch:1},view:{request(_,message) {
          pixels = message.frame.pixels
          return memoryPaint(message)
        }}})
      if (result.runner) t.after(() => result.runner.disconnect())
      assert.equal(result.screen,'game',result.message)
      return result
    }
    const {runner,game} = await open([path])
    const before = peekCatalogV2(root)
    assert.equal(before.target.order,1)
    await runner.request('key',{action:'a',down:true})
    const exact = await runner.request('advance',{},180)
    const memory = (await runner.request('memory')).result
    assert.equal(keypadLog(memory).samples.at(-1),1)
    fail(mode)
    await assert.rejects(runner.close())
    const {saves} = await runner.request('status')
    assert.equal(saves.recovery.reason,mode === 'sync' ? 'uncertain' : 'save-failed')
    assert.throws(() => lockGame(game,root),{code:'EBUSY'})
    assert.equal((await runner.request('advance',{},1000)).status.frameNumber,exact.status.frameNumber)
    const page = await recoveryMenu({runner,report:saves.recovery})
    const retry = await page.handle({type:'ui',key:{name:'return'}})
    assert.equal(retry.kind,'detach')
    assert.equal((await runner.close()).code,0)
    assert.deepEqual(runner.receipt,retry.response.result)
    assert.equal(runner.receipt.sequence,1)
    const {current,previous} = inspectIndexesV2(join(root,'games','gba',game.digest),game)
    assert.equal(previous.revision,1)
    assert.equal(current.revision,2)
    assert.equal(runner.receipt.revision,current.revision)
    assert.deepEqual(peekCatalogV2(root),before)
    const resumed = await open(['--resume-paused'])
    assert.equal(resumed.first.status.frameNumber,exact.status.frameNumber)
    assert.deepEqual(resumed.first.status.reasons,['wake'])
    assert.deepEqual(pixels,exact.result.frame.pixels)
    assert.deepEqual((await resumed.runner.request('memory')).result,memory)
    assert.equal((await resumed.runner.close()).code,0)
    assert.deepEqual(fs.readFileSync(path),rom)
  })

for (const kind of ['detach','autosave']) test('v2 confirms a lost ' + kind + ' receipt only from its exact index pair',
  {timeout:15000}, async t => {
    const f = storageFixture(t)
    const root = fs.realpathSync(f.dir), path = join(f.root,'Input.gba')
    const rom = keypadRom(), game = gba.identify(rom)
    fs.writeFileSync(path,rom)
    const dir = join(root,'games',game.system,game.digest)
    const file = join(dir,'game.json')
    const index = () => inspectIndexesV2(dir,game)
    let frame = 1, lost
    const player = {describe:() => ({snapshots:true,build:candidateBuild}),
      capture:() => ({...savedMoment(candidateBuild,frame),game})}
    const service = await checkpointService(null, {root,game,session:'lost',build:candidateBuild,
      route:{direct:true,path,flags:{muted:true}}, launch(workerData) {
        const worker = new Worker(new URL('../../../src/data/player-worker.mjs',import.meta.url),{workerData})
        // Suppress exactly one final receipt and let the real worker exit.
        const emit = worker.emit.bind(worker)
        worker.emit = (event, message, ...rest) => {
          if (!lost && event === 'message' && message?.result?.outcome === 'committed') {
            lost = message.result
            void worker.terminate()
            return true
          }
          return emit(event, message, ...rest)
        }
        return worker
      }})
    t.after(() => service.close({abandon:true}))
    service.attach(player)
    await service.publish({frameNumber:1,activeMs:0})
    const base = index().current
    const timing = {frameNumber:++frame,activeMs:5000,paused:true}
    const save = kind === 'detach' ? service.detach(timing,'home') : service.automatic(timing,true)
    const frozen = kind === 'detach' ? timing : {...timing,frameNumber:++frame,activeMs:5100}
    const waiting = kind === 'autosave' && service.detach(frozen,'home')
    await Promise.all([save,waiting].filter(Boolean).map(p => assert.rejects(p,{code:'EWORKER'})))
    assert.equal(service.status().recovery.reason,'uncertain')
    assert.equal(service.status().closed,false)
    const {current,previous} = index()
    assert.deepEqual(previous,base)
    assert.equal(current.revision,lost.revision)
    const retry = () => service.recover('retry',frozen)
    if (kind === 'detach') {
      const owner = lockGame(game,root)
      try { await assert.rejects(retry()) } finally { owner.close() }
      const journal = join(dir,'transition.json')
      fs.writeFileSync(journal,'unrelated',{mode:0o600})
      await assert.rejects(retry())
      assert.equal(fs.readFileSync(journal,'utf8'),'unrelated')
      fs.unlinkSync(journal)
      const fallback = join(dir,'game.previous.json')
      fs.writeFileSync(fallback,indexV2Codec.encode(current))
      await assert.rejects(retry())
      assert.deepEqual(index().previous,current)
      fs.writeFileSync(fallback,indexV2Codec.encode(previous))
      const other = structuredClone(current)
      other.slots[0] = {name:'Other',locked:true,ref:previous.automatic.ref}
      fs.writeFileSync(file,indexV2Codec.encode(other))
      await assert.rejects(retry())
      assert.deepEqual(index().current,other)
      assert.equal(service.status().recovery.reason,'uncertain')
      fs.writeFileSync(file,indexV2Codec.encode(current))
    }
    const receipt = await retry()
    assert.equal(receipt.outcome,'committed')
    assert.throws(() => lockGame(game,root),{code:'EBUSY'})
    if (kind === 'detach') {
      assert.equal(service.status().closed,true)
      assert.equal(receipt.sequence,lost.sequence)
      assert.equal(receipt.revision,lost.revision)
      assert.deepEqual(index(),{current,previous})
      assert.match(shortcutWarning(receipt),/Game saved.*unconfirmed.*library/)
    } else {
      assert.equal(service.status().closed,false)
      assert.equal(receipt.revision,lost.revision + 1)
      assert.equal((await service.preference({op:'read'})).requested.muted,true)
      assert.deepEqual(index().previous,current)
      await service.detach(frozen,'home')
    }
    await service.close()
    const owner = lockGame(game,root)
    try {
      const saved = readGeneration(owner,index().current.automatic.ref)
      assert.equal(saved.manifest.frameNumber,frozen.frameNumber)
      assert.deepEqual(saved.payloads,player.capture().payloads)
    } finally { owner.close() }
  })

// Historical runner coverage.
function setup(t) {
  const f = storageFixture(t)
  const path = join(f.root, 'fixture.gba')
  fs.writeFileSync(path,keypadRom())
  const fail = saveFault(t,f.dir)
  const frozen = Promise.withResolvers()
  async function open(during, audioSink = 'offline') {
    const result = await openVerified(parseCommand([path],'tames'), {openRunner,root:f.dir, scripted:true, audioSink,
      pane:{epoch:1}, onSaveFailure:frozen.resolve, view:{async request(_, msg) {
        during?.()
        return memoryPaint(msg)
      }}})
    assert.ok(result.runner, result.screen + ' ' + result.message)
    t.after(() => result.runner.disconnect())
    return result
  }
  return {...f, fail, open, frozen:frozen.promise}
}

for (const mode of ['stage','sync']) test('first save failure retains the lock and exact position through retry: '+mode,
  {timeout:10000}, async t => {
    const f = setup(t)
    const game = await f.open(() => f.fail(mode))
    assert.equal(game.screen, 'recovery')
    const {runner, report} = game
    assert.equal(report.durability,'none')
    assert.match(report.explanation,/No verified save/)
    assert.equal(report.reason,mode === 'sync' ? 'uncertain' : 'save-failed')
    assert.equal(peekCatalog(f.dir).target,null)
    assert.throws(() => lockGame(game.game, f.dir), {code:'EBUSY'})
    const frozen = await runner.request('advance', {}, 1000)
    assert.equal(frozen.audio.running,false)
    assert.equal(frozen.status.activeMs,0)
    assert.ok(frozen.status.reasons.includes('storage'))
    await assert.rejects(runner.request('event',{type:'resolved'}))
    await assert.rejects(runner.close())
    if (mode === 'sync') await assert.rejects(runner.request('recover',{action:'resume-1x'}))
    const copy = join(f.root,'verified')
    await assert.rejects(runner.request('recover',{action:'copy',destination:f.root}))
    assert.equal((await runner.request('status')).saves.recovery.reason,report.reason)
    const saved = await runner.request('recover',{action:'copy',destination:copy})
    assert.equal(saved.result.status, 'copied')
    const {pixels} = frozen.result.frame
    assert.deepEqual(readBackup(copy).payloads.frame, Buffer.from(pixels.buffer,pixels.byteOffset,pixels.byteLength))
    assert.equal(peekCatalog(f.dir).target,null)
    const result = await runner.request('recover',{action:'retry'})
    assert.equal(result.activity.status,'target')
    assert.equal(result.saves.revision,1)
    assert.deepEqual(result.status.reasons,['wake'])
    assert.equal(result.status.frameNumber,frozen.status.frameNumber)
    assert.equal(result.audio.running,false)
    assert.equal((await runner.request('key',{action:'a',down:true})).result,'consumed')
    await runner.close()
  })

for (const mode of ['stage','sync']) test('blur failure survives refocus and rejects unsafe return: '+mode,
  {timeout:10000}, async t => {
    const f = setup(t)
    const {runner} = await f.open()
    const step = await runner.request('advance',{},50)
    assert.ok(step.audio.running)
    f.fail(mode)
    await runner.request('event',{type:'blur'})
    const alert = await f.frozen
    assert.equal(alert.audio.running,false)
    assert.equal(alert.saves.recovery.durability,'verified')
    const focus = await runner.request('event',{type:'focus'})
    assert.ok(focus.status.reasons.includes('storage'))
    assert.equal((await runner.request('key',{action:'fastForward',down:true})).result,'paused')
    const still = await runner.request('advance',{},12000)
    assert.equal(still.saves.sequence,alert.saves.sequence)
    assert.equal(still.status.frameNumber,step.status.frameNumber)
    if (mode === 'sync') await assert.rejects(runner.request('recover',{action:'resume-1x'}))
    const resolved = await runner.request('recover',{action:mode === 'stage' ? 'resume-1x' : 'retry'})
    assert.deepEqual(resolved.status.reasons,['wake'])
    assert.equal(resolved.status.speed,1)
    assert.equal((await runner.request('key',{action:'a',down:true})).result,'consumed')
    await runner.close()
  })

test('an explicit discard requires confirmation and leaves the last good generation intact', {timeout:10000}, async t => {
  const f = setup(t)
  const game = await f.open()
  const {runner} = game
  await runner.request('advance',{},50)
  f.fail('stage')
  await runner.request('event',{type:'blur'})
  await f.frozen
  await assert.rejects(runner.request('recover',{action:'confirm-exit'}))
  assert.throws(() => lockGame(game.game, f.dir), {code:'EBUSY'})
  const exit = await runner.request('recover',{action:'confirm-exit',confirmed:true})
  assert.equal(exit.result.outcome,'discarded')
  await runner.closed
  const lock = lockGame(game.game,f.dir)
  try {
    const index = initializeIndex(lock)
    assert.equal(readGeneration(lock,index.histories[0].current).manifest.frameNumber,1)
  } finally { lock.close() }
})

test('a broken catalog after reservation cannot turn a committed game into a failed save', async t => {
  const f = setup(t)
  const game = await f.open(() => fs.writeFileSync(join(f.dir,'library.json'),'damaged'))
  assert.equal(game.screen,'game')
  assert.equal(game.first.activity.durable,true)
  assert.match(game.warning,/Game saved\. Recent games need repair\./)
  assert.equal(game.first.recovery,undefined)
  await game.runner.close()
  assert.match(shortcutWarning(game.runner.receipt),/Game saved.*path or ID/)
})

for (const destination of ['home','detach']) test('shortcut failure after ' + destination + ' exits cleanly and preserves progress', async t => {
  const f = setup(t)
  const {runner,game} = await f.open()
  const frozen = await runner.request('advance',{},245)
  const catalog = join(f.dir,'library.json')
  const before = fs.readFileSync(catalog)
  const input = new PassThrough(), events = new EventEmitter()
  input.isTTY = true
  input.setRawMode = value => { input.isRaw = value }
  const ended = Promise.withResolvers()
  const view = {closed:ended.promise, close() { ended.resolve({code:0}); return ended.promise }}
  const owner = supervise({input,events,runner,view,onBytes() {}})
  fs.writeFileSync(catalog,'damaged')
  const result = await owner.close({destination})
  assert.equal(result.saved,true)
  assert.equal(result.clean,true)
  assert.match(result.warning,/Game saved.*Shortcut.*path or ID.*repair/)
  assert.equal(input.isRaw,false)
  assert.equal(events.listenerCount('SIGINT'),0)
  assert.equal(fs.readFileSync(catalog,'utf8'),'damaged')
  lockGame(game,f.dir).close()
  const direct = await f.open()
  assert.equal(direct.first.status.frameNumber,frozen.status.frameNumber)
  await direct.runner.close()
  fs.writeFileSync(catalog,before)
  const byId = await openVerified(parseCommand(['resume','gba:'+game.digest]),{openRunner,root:f.dir,
    scripted:true,audioSink:'silent',pane:{epoch:1},view:{request:(_,message) => memoryPaint(message)}})
  t.after(() => byId.runner?.disconnect())
  assert.equal(byId.screen,'game')
  assert.equal(byId.first.status.frameNumber,frozen.status.frameNumber)
  await byId.runner.close()
  assert.equal(shortcutWarning(byId.runner.receipt),undefined)
})

test('a committed launch can retry writer setup without spending its ticket twice', async t => {
  const f = setup(t)
  const game = await f.open(() => f.fail('reopen'))
  assert.equal(game.screen, 'recovery')
  assert.equal(game.report.durability,'verified')
  const catalog = peekCatalog(f.dir)
  assert.ok(catalog.target)
  const {runner} = game
  await assert.rejects(runner.request('recover',{action:'resume-1x'}))
  const retry = await runner.request('recover',{action:'retry'})
  assert.equal(retry.activity.status,'target')
  assert.equal(retry.saves.revision,1)
  assert.deepEqual(retry.status.reasons,['wake'])
  assert.deepEqual(peekCatalog(f.dir),catalog)
  await runner.close()
})

test('safe return after an initial staging failure permits a later durable save', async t => {
  const f = setup(t)
  const {runner, game} = await f.open(() => f.fail('stage'))
  const resumed = await runner.request('recover',{action:'resume-1x'})
  assert.equal(resumed.result.outcome,'unsaved')
  assert.deepEqual(resumed.status.reasons,['wake'])
  assert.equal(peekCatalog(f.dir).target,null)
  await runner.request('key',{action:'a',down:true})
  const final = await runner.request('advance',{},100)
  await runner.close()
  const lock = lockGame(game,f.dir)
  try {
    const index = initializeIndex(lock)
    assert.equal(readGeneration(lock,index.histories[0].current).manifest.frameNumber,final.status.frameNumber)
  } finally { lock.close() }
})

test('a 4× detach supersedes an older autosave, then both launcher routes resume the exact frame',
  {timeout:20000}, async t => {
    const f = setup(t)
    const {runner,game} = await f.open(undefined,'silent')
    await runner.request('key',{action:'fastForward',down:true})
    await runner.request('key',{action:'l',down:true})
    f.fail('hold')
    for (let n=1; n<=5; ++n) await runner.request('advance',{},n*1000)
    const exact = await runner.request('advance',{},5115)
    assert.equal(exact.status.speed,4)
    assert.equal(exact.saves.active,'autosave')
    const bytes = (await runner.request('memory')).result
    assert.equal(keypadLog(bytes).samples.at(-1),512)
    const paused = await runner.request('key',{action:'detach',down:true})
    assert.equal(paused.status.frameNumber,exact.status.frameNumber)
    assert.equal(paused.status.speed,1)
    const close = runner.close()
    assert.equal(close,runner.close())
    assert.throws(() => lockGame(game,f.dir),{code:'EBUSY'})
    assert.equal(runner.receipt,undefined)
    fs.unlinkSync(join(f.dir,'test-save-fault'))
    assert.equal((await close).code,0)
    assert.equal(runner.receipt.sequence,2)
    assert.equal(runner.receipt.revision,3)
    const lock = lockGame(game,f.dir)
    try {
      const history = initializeIndex(lock).histories[0]
      assert.equal(readGeneration(lock,history.previous).manifest.activeMs,5000)
      assert.equal(readGeneration(lock,history.current).manifest.activeMs,5115)
    } finally { lock.close() }
    for (const launcher of ['termgba','tames']) {
      const frames = []
      const next = await openVerified(parseCommand(['--resume-paused'],launcher), {openRunner,root:f.dir,
        scripted:true,audioSink:'silent',pane:{epoch:1},view:{async request(_,msg) {
          frames.push(msg.frame.pixels)
          return memoryPaint(msg)
        }}})
      assert.equal(next.screen,'game',next.message)
      t.after(() => next.runner.disconnect())
      assert.notEqual(next.runner.pid,runner.pid)
      assert.deepEqual(frames,[exact.result.frame.pixels])
      assert.deepEqual((await next.runner.request('memory')).result,bytes)
      const {status} = next.first
      assert.deepEqual(status.reasons,['wake'])
      assert.equal(status.frameNumber,exact.status.frameNumber)
      assert.equal(status.activeMs,5115)
      assert.equal(status.speed,1)
      if (launcher === 'tames') {
        assert.equal((await next.runner.request('key',{action:'a',down:true})).result,'consumed')
        const step = await next.runner.request('advance',{},40)
        assert.equal(step.status.frameNumber,status.frameNumber+2)
        const log = keypadLog((await next.runner.request('memory')).result)
        assert.deepEqual(log.samples.slice(-2),[0,0])
      }
      assert.equal((await next.runner.close()).code,0)
    }
  })

test('a failed source sync cancels the reservation and leaves recovery with the original owner', async t => {
  const {switchGame} = await import('../../../src/app/switch.mjs')
  const {testRom} = await import('../../../src/diagnostics/test-rom.mjs')
  const {readGba} = await import('../../../src/systems/identity.mjs')
  const f = setup(t)
  const source = await f.open()
  const before = await source.runner.request('advance',{},100)
  const path = join(f.root,'other.gba')
  fs.writeFileSync(path,testRom())
  const target = peekCatalog(f.dir).target
  f.fail('sync')
  const blocked = await switchGame(source,{kind:'open',path},{openRunner,root:f.dir,pane:{epoch:1},scripted:true,
    view:{request(){ throw Error('Must not display the destination.') }}})
  assert.equal(blocked.screen,'recovery')
  assert.equal(blocked.report.reason,'uncertain')
  assert.equal(blocked.runner,source.runner)
  assert.deepEqual(peekCatalog(f.dir).target,target)
  assert.throws(() => lockGame(source.game,f.dir),{code:'EBUSY'})
  lockGame(readGba(path).identity,f.dir).close()
  const retry = await source.runner.request('recover',{action:'retry'})
  assert.deepEqual(retry.status.reasons,['menu','wake'])
  assert.equal(retry.status.frameNumber,before.status.frameNumber)
  await source.runner.close()
})

test('recovering a failed detach cannot present a deferred rollback',async t => {
  const {testRom} = await import('../../../src/diagnostics/test-rom.mjs')
  const {presentFirst} = await import('../../../src/app/startup.mjs')
  const f = setup(t)
  const source = await f.open()
  const original = source.runner
  const path = join(f.root,'other.gba')
  fs.writeFileSync(path,testRom())
  const runner = {...original,async request(action,...args) {
    const reply = await original.request(action,...args)
    if (action==='park') {
      await original.request('event',{type:'resize',columns:8,rows:4})
      throw Error('Lost park reply.')
    }
    return reply
  }}
  const restored = await switchGame({...source,runner},{kind:'open',path},{
    openRunner,root:f.dir,pane:{epoch:1},scripted:true,view:{request:()=>assert.fail('Unexpected write')}})
  assert.equal(restored.first.deferred,true)
  f.fail('stage')
  await assert.rejects(original.close())
  const recovered = await original.request('recover',{action:'resume-1x'})
  assert.deepEqual(recovered.status.reasons,['present','wake','tiny'])
  assert.deepEqual(recovered.activity,source.first.activity)
  await original.request('event',{type:'resize',columns:80,rows:24})
  const first = await presentFirst(original,source.delivery,{pane:{epoch:2}})
  assert.deepEqual(first.status.reasons,['wake'])
  await original.close()
  assert.equal(original.receipt.outcome,'committed')
})

test('discarding a failed initial stage permits a clean open when nothing survived', async t => {
  const f = setup(t)
  const first = await f.open(() => f.fail('stage'))
  assert.equal(first.report.durability,'none')
  await first.runner.request('recover',{action:'confirm-exit',confirmed:true})
  await first.runner.closed
  assert.equal(peekCatalog(f.dir).target,null)
  const next = await f.open()
  assert.equal(next.runner.ready.resumed,false)
  assert.equal(next.first.activity.status,'target')
  await next.runner.close()
})

import {recoveryMenu} from '../../../src/app/routes.mjs'
import {inputFocus} from '../../../src/ui/controls/focus.mjs'

test('failed detach offers recovery with field paste, escape, explicit discard and fresh retry',async t=>{
  const f=setup(t)
  const {runner}=await f.open()
  await runner.request('advance',{},90)
  f.fail('stage')
  await assert.rejects(runner.close())
  const {saves}=await runner.request('status')
  const page=await recoveryMenu({report:saves.recovery,runner})
  const focus=inputFocus({source:'kitty',resolve:()=>{}})
  focus.failure(true)
  const paint=()=>focus.presented(focus.status().epoch)
  const press=(name,eventType='press')=>focus.route({type:'key',key:{name,eventType}},0)
  function tap(name) {
    const command=press(name)
    press(name,'release')
    return command
  }
  function choose(id) {
    paint()
    page.handle(tap('home'))
    const index=page.model.items.findIndex(item=>item.id===id)
    assert.ok(index>=0)
    for (let i=0;i<index;i++) page.handle(tap('down'))
    return page.handle(tap('return'))
  }
  const field=await choose('copy')
  focus.push(field.owner)
  paint()
  const path=join(f.root,'emergency')
  await field.handle(focus.route({type:'paste',text:path},0))
  await field.handle(tap('return'))
  assert.ok(readBackup(path).manifest)
  focus.back()
  const confirm=await choose('confirm-exit')
  focus.push(confirm.owner)
  assert.equal(press('return'),undefined)
  paint()
  assert.equal(press('return','repeat'),undefined)
  press('return','release')
  assert.equal((await confirm.handle(tap('escape'))).screen,'recovery')
  assert.ok((await runner.request('status')).saves.failed)
  const result=await choose('retry')
  assert.ok(['detach','recovered'].includes(result.kind))
  assert.equal((await runner.close()).code,0)
})

test('slot publication failure allows copy, blocks saves and completes exactly once on retry',async t=>{
  const f=setup(t)
  const {runner}=await f.open(undefined,'silent')
  await runner.request('advance',{},120)
  await runner.request('event',{type:'menu'})
  const slots=async(action,data={})=>(await runner.request('slots',{action,...data})).result
  const {revision}=await slots('read')
  f.fail('sync')
  assert.equal((await slots('save',{number:1,revision})).status,'uncertain')
  await assert.rejects(runner.request('event',{type:'resume'}))
  await assert.rejects(runner.close())
  await runner.request('event',{type:'blur'})
  await runner.request('event',{type:'focus'})
  const destination=join(f.root,'preserved')
  assert.equal((await slots('copy',{destination})).status,'copied')
  assert.ok(fs.existsSync(join(destination,'game','game.json')))
  assert.equal((await slots('retry')).status,'committed')
  const read=await slots('read')
  assert.equal(read.revision,revision+1)
  assert.equal(read.slots[0].number,1)
  assert.ok(read.slots[0].ref)
  assert.equal((await runner.close()).code,0)
  assert.ok(runner.receipt)
})

import {switchGame} from '../../../src/app/switch.mjs'
test('an autosave failing during Library selection still owns the source through Retry and detach',async t=>{
  const f=setup(t)
  const source=await f.open(undefined,'silent')
  const {runner,game}=source
  await runner.request('advance',{},315)
  f.fail('stage')
  await runner.request('event',{type:'blur'})
  const frozen=await f.frozen
  const outcome=await switchGame(source,{kind:'demo',demo:'stripe-v1'},{
    resolve:()=>assert.fail('destination must not open')})
  assert.equal(outcome.screen,'recovery')
  assert.equal(outcome.runner,runner)
  assert.throws(()=>lockGame(game,f.dir),{code:'EBUSY'})
  assert.equal((await runner.request('recover',{action:'retry'})).saves.failed,false)
  assert.equal((await runner.close()).code,0)
  assert.ok(runner.receipt)
  const lock=lockGame(game,f.dir)
  try {
    const ref=initializeIndex(lock).histories[0].current
    assert.equal(readGeneration(lock,ref).manifest.frameNumber,frozen.status.frameNumber)
  } finally { lock.close() }
})
