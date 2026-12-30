import {runTrial, trialService} from '../../fixtures/legacy-runner.mjs'
import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {cartridges, cartridgeRom, clockRom} from '../../fixtures/cartridges.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {convertIndexesV1,ownedIndexesV2} from '../../../src/data/storage/index.mjs'
import {positionReader} from '../../../src/data/storage/read.mjs'
import {v2Registry} from '../../../src/systems/registry.mjs'
import {indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {recoverSlotV2} from '../../../src/data/storage/slot-service.mjs'
import {readSlotsV2} from '../../../src/data/storage/slots.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {slotRecoveryMenu} from '../../../src/ui/screens/recovery.mjs'
import {generationSnapshot} from '../../../src/systems/mgba/compat.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {mgba} from '../../fixtures/mgba.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {resolveTransition} from '../../../src/data/storage/transition.mjs'
import {prepareAdoption} from '../../../src/data/storage/portable.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {backupGame, backupRaw, cartridgeExportV2, exportFrozen, exportSave, inspectCartridge, readBackup} from '../../../src/data/storage/portable.mjs'

function sample(t, type = 'sram', publish = true) {
  const rom = type === 'clock' ? clockRom() : cartridgeRom(type)
  const game = {system: 'gba', digest: checksum(rom)}
  const io = storageFixture(t)
  const lock = lockGame(game, io.dir)
  t.after(() => lock.close({abandon: true}))
  const player = mgba.open(rom)
  try {
    for (let i = 0; i < 20; i++) player.step(i > 16 ? ['a'] : [])
    const moment = captureMoment(player, {frameNumber: 20, activeMs: 335, capturedAt: 1800000000000})
    const save = capture => {
      const base = initializeIndex(lock)
      const ref = stageGeneration(lock, capture)
      publishIndex(lock, base, checkpointIndex(base, capture.build, ref))
      return ref
    }
    const ref = publish ? save(moment) : null
    return {...io, lock, game, rom, moment, ref, save, dest: name => join(io.root, name)}
  } finally { player.close() }
}

function convertPair({lock,game}) {
  const path = join(lock.dir,'game.json'), previous = join(lock.dir,'game.previous.json')
  const converted = convertIndexesV1(game,{current:fs.readFileSync(path),
    previous:fs.existsSync(previous) ? fs.readFileSync(previous) : null})
  fs.writeFileSync(path,converted.current)
  if (converted.previous) fs.writeFileSync(previous,converted.previous)
}

function brokenSlot(t) {
  const f = sample(t,'clock')
  const {lock,game,moment,dest} = f
  const positions = positionReader(moment.build)
  const ref = stageGeneration(lock,moment)
  const base = initializeIndex(lock)
  const slot = {name:'Harbor',locked:true,ref}
  publishIndex(lock,base,{...base,revision:base.revision+1,
    slots:[{name:'Keep',locked:true,ref:f.ref},slot,null]})
  for (const [id,name] of [[f.ref,'other'],[ref,'match']]) exportSave(lock,id,dest(name),'checkpoint')
  convertPair(f)
  const dir = join(lock.dir,'generations',ref.id)
  fs.unlinkSync(join(dir,'frame.bin'))
  fs.writeFileSync(join(dir,'state.bin'),'partial')
  const current = () => ownedIndexesV2(lock).current
  const show = () => readSlotsV2(lock,positions).slots[1]
  const open = () => recoverSlotV2(lock,positions,{...show(),revision:current().revision})
  return {...f,positions,slot,current,show,open,folder:dir}
}

test('independent export requires the current build, indexes, battery and permission at confirmation',t => {
  const positions = positionReader(v2Registry.resolve('gba').defaultBuild)
  const f = sample(t)
  removeState(f)
  assert.throws(() => exportSave(f.lock,f.ref,f.dest('legacy')))
  convertPair(f)
  let allowed = true
  const owner = cartridgeExportV2(f.lock,positions,{authorize(system,operation,evidence) {
    return allowed ? v2Registry.authorize(system,operation,evidence) : {allowed:false}
  }})
  const choice = owner.inspect()
  assert.equal(choice.exportOnly,true)
  assert.equal(choice.canTravel,true)
  assert.deepEqual(choice.ref,f.ref)
  const destination = f.dest('refused')
  const attempt = patch => owner.exportSave({choice,destination,kind:'cartridge',confirmed:'export',...patch})
  for (const patch of [{kind:'checkpoint'},{confirmed:false},{choice:{...choice,size:1}}])
    assert.throws(() => attempt(patch))
  allowed = false
  assert.throws(() => attempt())
  allowed = true
  const path = join(f.lock.dir,'game.json')
  const original = fs.readFileSync(path)
  const {current} = ownedIndexesV2(f.lock)
  fs.writeFileSync(path,indexV2Codec.encode({...current,pins:[f.ref]}))
  assert.throws(() => attempt(),/changed/)
  current.automatic.fingerprint = current.histories[0].fingerprint = 'f'.repeat(64)
  fs.writeFileSync(path,indexV2Codec.encode(current))
  assert.equal(owner.inspect(),null)
  assert.throws(() => attempt())
  fs.writeFileSync(path,original)
  assert.throws(() => attempt())
  assert.deepEqual(owner.inspect(),choice)
  const folder = join(f.lock.dir,'generations',f.ref.id)
  fs.writeFileSync(join(folder,'clock.bin'),Buffer.alloc(20))
  assert.equal(owner.inspect(),null)
  fs.unlinkSync(join(folder,'clock.bin'))
  assert.deepEqual(owner.inspect(),choice)
  fs.writeFileSync(join(folder,'battery.srm'),Buffer.alloc(choice.size,42))
  assert.throws(() => attempt())
  assert.equal(owner.inspect(),null)
  assert.equal(fs.existsSync(destination),false)
  const rtc = sample(t,'clock')
  removeState(rtc)
  convertPair(rtc)
  assert.equal(cartridgeExportV2(rtc.lock,positions,v2Registry).inspect(),null)
})

test('v2 repairs only a matching slot after verifying and rereading the complete replacement',t=>{
  const f = brokenSlot(t)
  const before = f.snapshot(), index = f.current()
  const actions = f.open()
  assert.throws(()=>actions.repair(f.dest('other')),/matching/)
  assert.deepEqual(f.snapshot(),before)
  const match = f.dest('match')
  const file = join(match,'clock.bin')
  const bytes = fs.readFileSync(file)
  fs.writeFileSync(file,'damaged')
  assert.throws(()=>actions.repair(match))
  assert.deepEqual(f.snapshot(),before)
  fs.writeFileSync(file,bytes)
  assert.deepEqual(actions.repair(match),f.slot.ref)
  assert.deepEqual(f.current(),index)
  assert.equal(f.show().damaged,undefined)
  assert.deepEqual(f.positions.read(f.lock.dir,index,2).payloads,readBackup(match).payloads)
  assert.throws(f.open)
})

test('v2 requires separate unlock, successful backup and a fresh confirmation for only Slot 2',async t=>{
  const f = brokenSlot(t)
  const locked = f.open()
  assert.throws(()=>locked.archive(f.dest('denied')),/Unlock/)
  const revision = locked.unlock()
  assert.equal(f.current().revision,revision)
  assert.throws(()=>locked.archive(f.dest('stale')))
  const actions = f.open()
  const before = f.snapshot()
  assert.throws(()=>actions.archive(f.dest('other')),/fresh/)
  const cancel = actions.archive(f.dest('cancel'))
  cancel.cancel()
  assert.throws(cancel.clear)
  const tampered = actions.archive(f.dest('edited'))
  fs.writeFileSync(join(tampered.report.destination,'state.bin'),'changed')
  assert.throws(tampered.clear)
  assert.deepEqual(f.snapshot(),before)
  const backup = f.dest('archive')
  const copy = actions.archive(backup)
  assert.equal(copy.report.verified,false)
  assert.throws(()=>readBackup(backup),/Unverified/)
  const metadata = JSON.parse(fs.readFileSync(join(backup,'slot.json')))
  assert.equal(metadata.playable,false)
  assert.deepEqual(metadata.slot,{...f.slot,locked:false})
  assert.deepEqual(metadata.missing,['frame.bin'])
  for (const name of fs.readdirSync(f.folder))
    assert.deepEqual(fs.readFileSync(join(backup,name)),fs.readFileSync(join(f.folder,name)))
  const expected = f.current()
  expected.slots[1] = null
  expected.revision++
  assert.equal(copy.clear(),expected.revision)
  assert.deepEqual(f.current(),expected)
  assert.throws(copy.clear)
  assert.equal(fs.readFileSync(join(backup,'state.bin'),'utf8'),'partial')
  const writer = saveWriterV2(f.lock,{positions:f.positions})
  const reply = await writer.submit({...writer.status(),kind:'autosave',sequence:1,snapshot:f.moment})
  assert.equal(reply.cleanup,'complete')
  assert.equal(f.show().ref,null)
})

test('v2 rejects changed evidence, interrupted archives and an unreadable repaired slot',t=>{
  const f = brokenSlot(t)
  const actions = f.open()
  actions.unlock()
  const open = f.open()
  const before = f.snapshot()
  const failure = t.mock.method(fs,'writeFileSync',()=>{throw Error('disk full')})
  try { assert.throws(()=>open.archive(f.dest('failed')),/disk full/) }
  finally { failure.mock.restore() }
  assert.ok(!fs.existsSync(f.dest('failed')))
  assert.deepEqual(f.snapshot(),before)
  const copy = open.archive(f.dest('preserved'))
  fs.writeFileSync(join(f.folder,'state.bin'),'changed')
  assert.throws(copy.clear)
  assert.ok(f.show().damaged)
  const positions = {...f.positions,read(){throw Error('cannot reopen')}}
  const recovery = recoverSlotV2(f.lock,positions,{...f.show(),revision:f.current().revision})
  assert.throws(()=>recovery.repair(f.dest('match')),/cannot reopen/)
  assert.deepEqual(f.show().ref,f.slot.ref)
})

test('v2 recovery starts on Cancel and never clears on path submission or Escape',async t=>{
  const f = brokenSlot(t)
  const menu = () => slotRecoveryMenu({slot:f.show(),actions:f.open(),pathField:form=>form,refresh:()=>null})
  const key = (page,name) => page.handle({type:'ui',key:{name}})
  const choose = page => { key(page,'down'); return key(page,'return') }
  const unlock = choose(menu())
  assert.equal(unlock.model.items[unlock.model.selected].id,'cancel')
  await choose(unlock)
  const before = f.snapshot()
  const confirm = await choose(menu()).submit(f.dest('ui-copy'))
  assert.equal(confirm.model.items[confirm.model.selected].id,'cancel')
  await confirm.handle({type:'cancel'})
  assert.deepEqual(f.snapshot(),before)
})

for (const type of ['sram', 'eeprom512', 'eeprom8k', 'flash64', 'flash128']) {
  test(type + ' export carries exact identity, size, clock policy, format and verified boot evidence', t => {
    const f = sample(t, type)
    const before = f.snapshot()
    const output = exportSave(f.lock, f.ref, f.dest('copy'))
    assert.equal(output.status, 'copied')
    assert.equal(output.source, f.ref.id)
    assert.deepEqual(output.game, f.game)
    assert.equal(output.clock, 'none')
    assert.equal(output.size, f.moment.payloads.battery.length)
    assert.equal(output.cartridge, f.moment.cartridge)
    const copy = readBackup(output.destination)
    assert.deepEqual(copy.battery, f.moment.payloads.battery)
    assert.deepEqual(copy.header.ref, f.ref)
    assert.equal(inspectCartridge(mgba, f.rom, copy).verified, true)
    assert.throws(() => exportSave(f.lock, f.ref, f.dest('copy')), /fresh/)
    assert.deepEqual(readBackup(output.destination).battery, copy.battery)
    fs.writeFileSync(join(output.destination, 'battery.srm'), Buffer.alloc(output.size))
    assert.throws(() => readBackup(output.destination), /payload/)
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const type of ['clock', 'none']) {
  test(type + ' exports a full restorable moment without making a portable memory claim', t => {
    const f = sample(t, type)
    const dest = f.dest('complete')
    const offer = exportSave(f.lock, f.ref, dest)
    assert.equal(offer.status, 'unavailable')
    assert.deepEqual(offer.actions, ['checkpoint', 'cancel'])
    assert.equal(fs.existsSync(dest), false)
    const report = exportSave(f.lock, f.ref, dest, 'checkpoint')
    assert.equal(report.clock, f.moment.clock)
    const copy = readBackup(dest)
    assert.deepEqual(copy.payloads, f.moment.payloads)
    const player = mgba.open(f.rom)
    try {
      const frame = player.restore(generationSnapshot(copy, copy.ref))
      assert.deepEqual(Buffer.from(frame.pixels.buffer), f.moment.payloads.frame)
      assert.deepEqual(player.capture().payloads.clock, f.moment.payloads.clock)
    } finally { player.close() }
  })
}

test('lost indexes and conflicting bytes allow a byte-verified, unverified-game copy with no source writes', t => {
  const f = sample(t)
  f.save(f.moment)
  for (const file of ['game.json', 'game.previous.json']) fs.writeFileSync(join(f.lock.dir, file), 'bad')
  const changed = Buffer.alloc(f.moment.payloads.battery.length, 7)
  fs.writeFileSync(join(f.lock.dir, 'generations', f.ref.id, 'battery.srm'), changed)
  fs.writeFileSync(join(f.dir, f.game.digest + '.srm'), f.moment.payloads.battery, {mode: 0o600})
  const before = f.snapshot()
  const open = fs.openSync, writes = []
  const stub = t.mock.method(fs, 'openSync', (path, flags, ...args) => {
    if (typeof path === 'string' && path.startsWith(fs.realpathSync(f.dir) + '/') &&
        (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT))) writes.push(path)
    return open(path, flags, ...args)
  })
  assert.throws(() => exportSave(f.lock, f.ref, f.dest('unsafe')), /Unverified/)
  const copy = backupGame(f.lock, f.dest('recovered'))
  stub.mock.restore()
  assert.deepEqual(writes, [])
  assert.deepEqual(f.snapshot(), before)
  assert.equal(copy.verified, false)
  assert.throws(() => readBackup(copy.destination), /Unverified/)
  assert.deepEqual(fs.readFileSync(join(copy.destination, 'legacy', f.game.digest + '.srm')),
    f.moment.payloads.battery)
  assert.deepEqual(fs.readFileSync(join(copy.destination, 'game', 'generations', f.ref.id, 'battery.srm')), changed)
  for (const file of copy.files) {
    const bytes = fs.readFileSync(join(copy.destination, file.name))
    assert.equal(checksum(bytes), file.hash)
    assert.equal(bytes.length, file.size)
  }
})

test('raw saves of unknown identity stay unverified and an unsaved first frame can be copied elsewhere', t => {
  const f = sample(t, 'sram', false)
  const before = f.snapshot()
  const source = f.dest('local.sav')
  fs.writeFileSync(source, f.moment.payloads.battery, {mode: 0o600})
  const raw = backupRaw(source, f.dest('raw'))
  assert.equal(raw.verified, false)
  assert.deepEqual(fs.readFileSync(join(raw.destination, 'unverified.srm')), f.moment.payloads.battery)
  assert.throws(() => readBackup(raw.destination), /Unverified/)
  const frozen = exportFrozen(f.lock, f.moment, f.dest('frozen'))
  assert.deepEqual(readBackup(frozen.destination).payloads, f.moment.payloads)
  assert.deepEqual(f.snapshot(), before)
})

test('occupied, nested, redirected and failed destinations retain the source and never claim success', t => {
  const f = sample(t)
  const before = f.snapshot()
  const dest = f.dest('backup')
  fs.symlinkSync(f.dir, dest)
  assert.throws(() => backupGame(f.lock, dest), /fresh/)
  assert.throws(() => backupGame(f.lock, join(dest, 'nested')), /fresh/)
  fs.unlinkSync(dest)
  fs.writeFileSync(dest, 'untouched')
  assert.throws(() => exportSave(f.lock, f.ref, dest), /fresh/)
  assert.equal(fs.readFileSync(dest, 'utf8'), 'untouched')
  fs.unlinkSync(dest)
  const write = fs.writeFileSync
  const stub = t.mock.method(fs, 'writeFileSync', (fd, bytes, ...rest) => {
    if (bytes.toString('utf8', 0, 100).includes('"kind":"cartridge"')) throw Error('last write failed')
    return write(fd, bytes, ...rest)
  })
  assert.throws(() => exportSave(f.lock, f.ref, dest), /last write/)
  stub.mock.restore()
  assert.equal(fs.existsSync(dest), false)
  assert.deepEqual(fs.readdirSync(f.root), ['data'])
  const sync = fs.fsyncSync
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.existsSync(dest)) throw Error('parent flush failed')
    return sync(fd)
  })
  assert.throws(() => exportSave(f.lock, f.ref, dest), {code: 'EUNCERTAIN'})
  fault.mock.restore()
  assert.throws(() => exportSave(f.lock, f.ref, dest), /fresh/)
  assert.deepEqual(f.snapshot(), before)
})

test('an internally conflicting generation stays copy-only even with valid hashes on every file', t => {
  const f = sample(t)
  const moment = structuredClone(f.moment)
  moment.payloads.battery[1] ^= 1
  const inconsistent = f.save(moment)
  const before = f.snapshot()
  assert.throws(() => exportSave(f.lock, inconsistent, f.dest('portable')), /disagree/)
  assert.equal(backupGame(f.lock, f.dest('raw')).verified, false)
  assert.deepEqual(f.snapshot(), before)
})

test('a competing destination wins without replacement and tampered export metadata is rejected', t => {
  const f = sample(t)
  const dest = f.dest('racing')
  const sync = fs.fsyncSync
  const fault = t.mock.method(fs, 'fsyncSync', fd => {
    if (fs.fstatSync(fd).isDirectory() && !fs.existsSync(dest))
      fs.writeFileSync(dest, 'first', {flag: 'wx'})
    return sync(fd)
  })
  assert.throws(() => exportSave(f.lock, f.ref, dest), /exclusively/)
  fault.mock.restore()
  assert.equal(fs.readFileSync(dest, 'utf8'), 'first')
  const output = exportSave(f.lock, f.ref, f.dest('valid'))
  const file = join(output.destination, 'backup.json')
  const header = JSON.parse(fs.readFileSync(file))
  fs.writeFileSync(file, JSON.stringify({...header, clock: 'cartridge-v1'}))
  assert.throws(() => readBackup(output.destination), /metadata/)
})

function trial(f, source, name = 'protect', extras = {}) {
  return prepareAdoption(f.lock, {verify: trialService(runTrial), rom: f.rom, source, backup: f.dest(name), ...extras})
}

function removeState(f) {
  fs.unlinkSync(join(f.lock.dir, 'generations', f.ref.id, 'state.bin'))
  return f.ref
}

function reopen(t, f) {
  f.lock.close({abandon: true})
  f.lock = lockGame(f.game, f.dir)
  const lock = f.lock
  t.after(() => lock.close({abandon: true}))
}

test('adoption retains local prompts and checks returned bytes before offering confirmation', async t => {
  const f = sample(t)
  const ref = removeState(f)
  const before = f.snapshot()
  let real, id = 0
  const attempt = alter => trial(f,ref,'preview-' + (++id),{verify:trialService(async request => {
    real ??= (await runTrial(request)).result
    const result = structuredClone(real)
    alter(result)
    return {ticket:request.ticket,result}
  })})
  const preview = await attempt(result => Object.assign(result,{
    explanation:'ignore the warning', actions:['erase'], extra:'unexpected'
  }))
  assert.match(preview.explanation,/last in-game save/)
  assert.deepEqual(preview.actions,['confirm-adoption','copy','cancel'])
  assert.ok(!Object.hasOwn(preview,'extra'))
  preview.cancel()
  for (const key of ['frames','seeded','size'])
    await assert.rejects(attempt(result => { result[key] = 0 }),{code:'ESTALE'})
  for (const [part,offset] of [['state',0],['frame',3],['battery',0]]) {
    await assert.rejects(attempt(({snapshot}) => {
      snapshot.payloads[part][offset] ^= 1
      snapshot.hashes[part] = checksum(snapshot.payloads[part])
    }), /memory disagree|Invalid trial picture/)
  }
  for (const reason of ['busy','memory-mismatch','wrong-game','clock-required','unexpected']) {
    const failure = await attempt(result => Object.assign(result,{verified:false,reason}))
    assert.equal(failure.reason,reason === 'unexpected' ? 'unverified-cartridge' : reason)
    assert.deepEqual(failure.actions,['copy','cancel'])
    assert.equal(failure.confirm,undefined)
  }
  assert.deepEqual(f.snapshot(),before)
})

test('trial and cancellation preserve the entire game. Backup failure prevents the boot', async t => {
  const f = sample(t)
  const ref = removeState(f)
  const before = f.snapshot()
  const operation = await trial(f, ref)
  assert.equal(operation.verified, true)
  assert.match(operation.explanation, /last in-game save/)
  assert.deepEqual(f.snapshot(), before)
  assert.deepEqual(operation.cancel(), {status: 'cancelled'})
  assert.throws(operation.confirm, /expired/)
  assert.deepEqual(f.snapshot(), before)
  const verify = t.mock.fn(trialService(runTrial))
  await assert.rejects(() => trial(f, ref, 'protect', {verify}), /fresh/)
  assert.equal(verify.mock.callCount(), 0)
  assert.deepEqual(f.snapshot(), before)
})

for (const {id,size} of cartridges.filter(device=>device.size)) test(id +
    ' adoption survives another in-game write and reopening without aliasing preview pixels', async t => {
  const f = sample(t,id)
  const pending = await trial(f, removeState(f))
  const expected = Buffer.from(pending.frame)
  pending.frame.fill(0)
  const result = pending.confirm()
  assert.equal(result.operation, 'adopt')
  assert.equal(result.outcome, 'completed')
  assert.throws(pending.confirm, /expired/)
  const original = join(result.backup, 'game', 'generations', f.ref.id, 'battery.srm')
  assert.deepEqual(fs.readFileSync(original), f.moment.payloads.battery)
  reopen(t, f)
  let ref = initializeIndex(f.lock).histories[0].current
  const data = readGeneration(f.lock, ref)
  assert.deepEqual(data.payloads.frame, expected)
  assert.equal(data.payloads.battery.length,size)
  const player = mgba.open(f.rom)
  try {
    player.restore(generationSnapshot(data, ref))
    assert.equal(player.readMemory()[1], 0x3c)
    for (let i = 0; i < 4; ++i) player.step(['start'])
    assert.equal(player.readMemory()[1], 0x18)
    const later = captureMoment(player, {frameNumber: 124, activeMs: 67, capturedAt: Date.now()})
    const base = initializeIndex(f.lock)
    const next = stageGeneration(f.lock, later, ref.id)
    publishIndex(f.lock, base, checkpointIndex(base, later.build, next))
  } finally { player.close() }
  reopen(t, f)
  ref = initializeIndex(f.lock).histories[0].current
  const restored = mgba.open(f.rom)
  try {
    restored.restore(generationSnapshot(readGeneration(f.lock, ref), ref))
    const expectedMemory=Buffer.from(data.payloads.battery)
    expectedMemory[1]=0x18
    assert.deepEqual(restored.readMemory(),expectedMemory)
  } finally { restored.close() }
  assert.deepEqual(fs.readFileSync(original), f.moment.payloads.battery)
})

test('a clean destination has no save until confirmation. Incoming and current bytes are rechecked', async t => {
  const source = sample(t)
  const output = exportSave(source.lock, source.ref, source.dest('portable'))
  const f = sample(t, 'sram', false)
  const before = f.snapshot()
  const first = await trial(f, output.destination)
  assert.equal(first.verified, true)
  assert.deepEqual(f.snapshot(), before)
  fs.writeFileSync(join(first.backup, 'incoming/battery.srm'), 'tampered')
  assert.throws(first.confirm, /verification/)
  assert.deepEqual(f.snapshot(), before)
  const next = await trial(f, output.destination, 'second')
  assert.equal(next.confirm().outcome, 'completed')
  assert.equal(initializeIndex(f.lock).revision, 1)
  const pending = await trial(f, output.destination, 'third')
  f.save(f.moment)
  assert.throws(pending.confirm, {code: 'ESTALE'})
  const changed = await trial(f, output.destination, 'fourth')
  const after = f.snapshot()
  fs.writeFileSync(join(output.destination, 'battery.srm'), 'changed')
  assert.throws(changed.confirm, /payload|changed/)
  assert.deepEqual(f.snapshot(), after)
})

for (const after of [false, true]) {
  test('interrupted adoption restarts twice with one outcome, after rename=' + after, async t => {
    const f = sample(t)
    const base = initializeIndex(f.lock)
    const ref = removeState(f)
    const pending = await trial(f, ref)
    const path = join(f.lock.dir, 'game.json')
    const rename = fs.renameSync
    const fault = t.mock.method(fs, 'renameSync', (from, to) => {
      if (to !== path) return rename(from, to)
      if (after) rename(from, to)
      throw Error('interrupted adoption')
    })
    assert.throws(pending.confirm, /interrupted adoption/)
    fault.mock.restore()
    reopen(t, f)
    const result = resolveTransition(f.lock)
    assert.equal(result.outcome, after ? 'completed' : 'rolled-back')
    if (!after) assert.deepEqual(result.index, base)
    else readGeneration(f.lock, result.index.histories[0].current)
    reopen(t, f)
    assert.equal(resolveTransition(f.lock).outcome, 'none')
    assert.deepEqual(initializeIndex(f.lock), result.index)
    assert.deepEqual(fs.readFileSync(join(pending.backup, 'incoming/battery.srm')), f.moment.payloads.battery)
    if (!after) assert.equal((await trial(f, ref, 'retry')).confirm().outcome, 'completed')
  })
}

test('unknown, wrong-game and clock-bearing sources cannot offer confirmation', async t => {
  const f = sample(t)
  const other = sample(t, 'flash64')
  const path = exportSave(other.lock, other.ref, other.dest('external')).destination
  const raw = f.dest('unknown.srm')
  fs.writeFileSync(raw, f.moment.payloads.battery, {mode: 0o600})
  const clock = sample(t, 'clock')
  for (const result of [await trial(f, raw), await trial(f, path), await trial(clock, clock.ref)]) {
    assert.equal(result.verified, false)
    assert.deepEqual(result.actions, ['copy', 'cancel'])
    assert.equal(result.confirm, undefined)
  }
})

test('the newest frozen bytes are backed up independently. Missing state never excuses another damaged payload', async t => {
  const f = sample(t)
  const current = {...f.moment, capturedAt: f.moment.capturedAt + 120000}
  const original = removeState(f)
  const pending = await trial(f, original, 'first', {frozen: current})
  assert.equal(pending.ageMs, 120000)
  assert.match(pending.explanation, /2 minutes older/)
  assert.deepEqual(fs.readFileSync(join(pending.backup, 'frozen/state.bin')), current.payloads.state)
  pending.cancel()
  const before = initializeIndex(f.lock)
  fs.writeFileSync(join(f.lock.dir, 'generations', original.id, 'frame.bin'), 'broken')
  const damaged = await trial(f, original, 'second')
  assert.throws(damaged.confirm, /orphan data/)
  assert.deepEqual(initializeIndex(f.lock), before)
})

test('a first import interrupted before index replacement leaves revision zero writable on retry', async t => {
  const src = sample(t)
  const source = exportSave(src.lock, src.ref, src.dest('bundle')).destination
  const f = sample(t, 'sram', false)
  const pending = await trial(f, source)
  const rename = fs.renameSync
  const fault = t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === join(f.lock.dir, 'game.json')) throw Error('interrupted')
    return rename(from, to)
  })
  assert.throws(pending.confirm, /interrupted/)
  fault.mock.restore()
  reopen(t, f)
  assert.equal(resolveTransition(f.lock).outcome, 'rolled-back')
  assert.equal(initializeIndex(f.lock).revision, 0)
  const base = initializeIndex(f.lock)
  const ref = stageGeneration(f.lock, f.moment)
  const published = publishIndex(f.lock, base, checkpointIndex(base, f.moment.build, ref))
  assert.equal(published.revision, 1)
})

if (process.platform === 'win32') test('Windows registered offline inspection and backup', async () => {
  const {execFileSync} = await import('node:child_process')
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot,Core} = process.env
  assert.equal(Core,'common')
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const {capture,savedMoment} = await import('../../fixtures/records.mjs')
  const {snapshot} = await import('../../fixtures/storage.mjs')
  // Seal just this disposable controller. No emulator is built or registered.
  fs.writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {readFileSync,readdirSync,readlinkSync,unlinkSync,writeFileSync} from 'node:fs'
    import {pathToFileURL} from 'node:url'
    import {candidateRecovery} from './src/app/recovery.mjs'
    import {recover} from './src/app/app.mjs'
    import {commandHelp,parseCandidateCommand} from './src/app/cli.mjs'
    import {inspectCommand} from './src/app/inspection.mjs'
    import {createRegistry,v2Registry as systems} from './src/systems/registry.mjs'
    import {gba} from './src/systems/profile.mjs'
    import {candidateBuild,verifyCandidateBuild} from './src/systems/mgba/compat.mjs'
    import {testRom} from './src/diagnostics/test-rom.mjs'
    import {createPrivateDirectory,writeNew} from './src/data/files.mjs'
    import {openCurrentWriter} from './src/data/upgrade/replay.mjs'
    import {switchPosition} from './src/data/launch.mjs'
    import {gameKey,peekCatalogV2} from './src/data/library/catalog.mjs'
    import {reserveOrderV2,recordActivityV2} from './src/data/library/activity.mjs'
    import {recordOpenV2} from './src/data/storage/activity.mjs'
    import {ownedIndexesV2,publishIndexV2} from './src/data/storage/index.mjs'
    import {recoverSlotV2} from './src/data/storage/slot-service.mjs'
    import {positionReader} from './src/data/storage/read.mjs'
    import {cartridgeExportV2,exportFrozen,readBackup,restoreSlotFiles} from './src/data/storage/portable.mjs'
    ${capture}
    ${savedMoment}
    ${snapshot}
    ${offlineCheck}
    const build = verifyCandidateBuild({...candidateBuild,
      options:'bfc241581a592acf1932fcbe9043ed5a8f8eb1d7916485473ee092058376fe1e'})
    await offlineCheck()
  `)
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && fs.statSync(join(stage,name)).isFile())
      files[id] = checksum(fs.readFileSync(join(stage,name)))
  }
  assert.equal(files['registration.json'],pin)
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,windowsHide:true,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  const output = execFileSync(exe,[],{cwd,env,encoding:'utf8',timeout:30000,windowsHide:true,stdio:'pipe'})
  assert.match(output,/playability are unverified/)
  assert.match(output,/Offline backup passed/)
})

async function offlineCheck() {
  const scratch = join(import.meta.dirname,'inputs','offline')
  const root = join(scratch,'store'), path = join(scratch,'Lost game.gba')
  const list = () => inspectCommand({kind:'list',json:true},{candidate:true,root})
  assert.deepEqual(systems.ids,[])
  assert.deepEqual(readdirSync(join(import.meta.dirname,'images')).sort(),
    ['files.dll','gamepad.dll','images.dll','restrict.dll'])
  assert.deepEqual(JSON.parse((await list()).out).games,[])
  createPrivateDirectory(scratch)
  const registry = createRegistry([{profile:gba,factory:'fixture',bridge:null,builds:[build]}])
  const rom = testRom(), game = gba.identify(rom)
  writeNew(path,rom)
  const lease = await openCurrentWriter(root,{registry})
  const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
  const positions = positionReader(build), initial = {...savedMoment(build,7),game}
  const ticket = await reserveOrderV2(lease,lock,{registry,path,direct:true})
  recordOpenV2(lock,ticket,{initial,path,playedAt:100},positions)
  assert.equal((await recordActivityV2(lease,lock,ticket,100,{registry})).status,'target')
  const resume = () => switchPosition(root,game,registry,{resume:true},lock)
  const {ref} = ownedIndexesV2(lock).current.automatic
  const state = join(lock.dir,'generations',ref.id,'state.bin')
  assert.ok(resume())
  const otherBuild = createRegistry([{profile:gba,factory:'fixture',bridge:null,builds:[candidateBuild]}])
  assert.equal(switchPosition(root,game,otherBuild,{resume:true},lock),undefined)

  const checkpoint = join(scratch,'checkpoint')
  exportFrozen(lock,{...savedMoment(build,9),game},checkpoint)
  const {ref:manual} = readBackup(checkpoint)
  const {current} = ownedIndexesV2(lock)
  const index = {...current,revision:current.revision+1,slots:[{ref:manual,name:'',locked:false},null,null,null]}
  const restore = check => restoreSlotFiles(lock,positions,index,1,checkpoint,check)
  assert.throws(() => restore(() => { throw Error('Changed before publication') }),/Changed before publication/)
  assert.deepEqual(restore(() => lock.assertHeld()),manual)
  publishIndexV2(lock,current,index)
  const openSlot = () => recoverSlotV2(lock,positions,{number:1,revision:index.revision,ref:manual})
  const frame = join(lock.dir,'generations',manual.id,'frame.bin')
  unlinkSync(frame)
  assert.throws(() => restore(() => writeNew(frame,'competing file')),{code:'EEXIST'})
  assert.equal(readFileSync(frame,'utf8'),'competing file')
  unlinkSync(frame)
  assert.deepEqual(openSlot().repair(checkpoint),manual)
  unlinkSync(frame)
  const archive = openSlot().archive(join(scratch,'damaged'))
  assert.equal(archive.clear(),index.revision+1)
  assert.equal(ownedIndexesV2(lock).current.slots[0],null)
  assert.ok(resume())

  writeFileSync(state,'partial')
  assert.equal(resume(),undefined)
  unlinkSync(path)
  const cartridge = cartridgeExportV2(lock,positions,registry)
  const destination = join(scratch,'battery')
  cartridge.exportSave({choice:cartridge.inspect(),kind:'cartridge',confirmed:'export',destination})
  assert.deepEqual(readBackup(destination).battery,initial.payloads.battery)
  lease.close()

  const before = snapshot(root)
  const entry = peekCatalogV2(root).entries[0]
  const listed = JSON.parse((await list()).out)
  assert.deepEqual(await inspectCommand({kind:'config',operation:'check'},{candidate:true,root}),
    {out:'Configuration OK.'})
  assert.deepEqual(listed.games,[{id:'gba:'+game.digest.slice(0,8),title:'Saved game',played:true}])
  let attempts = 0
  const unexpected = () => { attempts++; assert.fail('Unexpected emulator access') }
  const page = await candidateRecovery({root,entry,systems,inspect:unexpected,run:unexpected,present:unexpected})
  const press = (view,name) => view.handle({type:'ui',key:{name}})
  assert.deepEqual(page.model.items.map(item => item.id),['cancel','inspect','copy'])
  press(page,'down')
  const details = await press(page,'return')
  assert.match(details.model.description,/0 verified positions/)
  press(page,'end')
  const field = await press(page,'return')
  const copy = join(scratch,'Saved 森 %20')
  async function submit(text) {
    await field.handle({type:'ui',key:{name:'u',ctrl:true}})
    await field.handle({type:'paste',text})
    return press(field,'return')
  }
  const names = readdirSync(scratch)
  for (const bad of [destination,join(root,'nested'),'\\\\invalid\\share\\copy',copy+':stream']) {
    await submit(bad)
    assert.ok(field.model.warning)
    assert.deepEqual(readdirSync(scratch),names)
  }
  assert.match((await submit(pathToFileURL(copy).href)).model.warning,/unverified/)
  await page.close()
  const expected = snapshot(lock.dir).filter(([name]) => name !== 'session.lock')
  function check(folder) {
    assert.deepEqual(snapshot(join(folder,'game')),expected)
    assert.equal(JSON.parse(readFileSync(join(folder,'backup.json'))).kind,'unverified')
    assert.throws(() => readBackup(folder),/Unverified/)
  }
  check(copy)
  const other = join(scratch,'Command copy')
  const parse = (...args) => parseCandidateCommand(args,process.argv[1],systems)
  const help = commandHelp(systems)
  assert.match(help,/tames recover <game\.gba>/)
  assert.doesNotMatch(help,/--test-rom|Open game|Try demo/)
  assert.throws(() => parse(path),{code:'EUSAGE',message:/No consoles are enabled/})
  assert.throws(() => parse('--test-rom'),{code:'EUSAGE',message:/game is unavailable/})
  const request = parse('recover','"'+path+'"','"'+other+'"')
  assert.deepEqual(request,{kind:'recover',path,destination:other})
  await recover(request,{root,inspect:unexpected})
  check(other)
  assert.equal(switchPosition(root,game,registry,{resume:true}),undefined)
  assert.deepEqual(snapshot(root),before)
  assert.equal(attempts,0)
  console.log('Offline backup passed')
}
