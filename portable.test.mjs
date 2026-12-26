import assert from 'node:assert/strict'
import {test} from 'node:test'
import fs from 'node:fs'
import {join} from 'node:path'
import {cartridgeRom, clockRom} from './fixtures/cartridges.mjs'
import {storageFixture} from './fixtures/storage.mjs'
import {captureMoment, generationSnapshot} from './host/snapshot.mjs'
import {mgba} from './mgba.mjs'
import {lockGame} from './storage/lock.mjs'
import {checksum} from './storage/schema.mjs'
import {stageGeneration} from './storage/generation.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from './storage/index.mjs'
import {backupGame, backupRaw, exportFrozen, exportSave, inspectCartridge, readBackup} from './storage/portable.mjs'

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
