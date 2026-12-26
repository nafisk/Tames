import {trialService} from '../../../src/data/storage/trial.mjs'
import {runTrial} from '../../../src/runtime/trial.mjs'
import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {cartridges, cartridgeRom, clockRom} from '../../fixtures/cartridges.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {generationSnapshot} from '../../../src/contracts/snapshot.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {mgba} from '../../../src/systems/mgba/mgba.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {checksum} from '../../../src/contracts/records.mjs'
import {readGeneration, stageGeneration} from '../../../src/data/storage/generation.mjs'
import {resolveTransition} from '../../../src/data/storage/transition.mjs'
import {prepareAdoption} from '../../../src/data/storage/portable.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {backupGame, backupRaw, exportFrozen, exportSave, inspectCartridge, readBackup} from '../../../src/data/storage/portable.mjs'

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
