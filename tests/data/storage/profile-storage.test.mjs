import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {MessageChannel} from 'node:worker_threads'
import {crc32} from 'node:zlib'
import {expectedSystems} from '../../../scripts/verify-release.mjs'
import {checksum, filenames, fingerprintId, limits, manifestCodecFor} from '../../../src/contracts/records.mjs'
import {generationSnapshot, sealSnapshot, timedCapture, verifySnapshot} from '../../../src/contracts/snapshot.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {libraryPreviewV2} from '../../../src/data/library/preview.mjs'
import {prepareGenerationV2} from '../../../src/data/storage/generation.mjs'
import {checkpointIndex, inspectIndexesV2, ownedIndexesV2, publishIndexV2} from '../../../src/data/storage/index.mjs'
import {portableSavesV2, readBackup} from '../../../src/data/storage/portable.mjs'
import {positionReader, readGeneration} from '../../../src/data/storage/read.mjs'
import {inspectRecoveryV2} from '../../../src/data/storage/recovery.mjs'
import {emptyIndexV2, indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {readSlotsV2} from '../../../src/data/storage/slots.mjs'
import {runStorageWorkerV2} from '../../../src/data/storage/worker.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {captureMoment} from '../../../src/runtime/snapshot.mjs'
import {manifestCodec, saveProfile} from '../../../src/systems/mgba/compat.mjs'
import {systemProfile, timing} from '../../../src/systems/profile.mjs'
import {gbaDescriptor} from '../../fixtures/mgba.mjs'
import {createRegistry, v2Registry} from '../../../src/systems/registry.mjs'
import {capture, manifest as fixedManifest, savedMoment} from '../../fixtures/records.mjs'
import {cartridges, cartridgeRom, clockRom} from '../../fixtures/cartridges.mjs'
import {handheld, handheldLog} from '../../fixtures/handhelds.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'

const ceilings = {state:16 << 20, frame:16 << 20, battery:1 << 20, clock:65536}
const gbaMax = {state:528448, frame:153600, battery:131072, clock:20}
const gbMax = {state:202752, frame:92160, battery:131072, clock:26}
const gbaCases = [...cartridges, {id:'clock', size:65536, timer:true}]
const gbCases = [
  {id:'none', type:0, ramSize:0, size:0},
  {id:'mbc1', type:3, ramSize:3, romSize:6, size:32768},
  {id:'mbc3-rtc', type:0x10, ramSize:3, size:32768, timer:true},
  {id:'mbc5', type:0x1b, ramSize:4, size:131072},
  // Only volatile banks extend the serialized machine image.
  {id:'mbc5-volatile', type:0x1a, ramSize:4, size:0, volatile:131072}
]

assert.deepEqual(expectedSystems, expectedSystems.length === 1 ? ['gba'] : ['gba','gbc','gb'])
assert.deepEqual(v2Registry.ids, expectedSystems)
assert.deepEqual(limits, {index:262144, manifest:16384, ...ceilings})

test('a retired v1 capture is readable offline only with its registered build and memory layout', () => {
  const {profile, builds, defaultBuild: build} = gbaDescriptor
  const retired = createRegistry([{profile, builds, status:'retired'}])
  const codec = manifestCodecFor(retired.saveProfile)
  const record = {...fixedManifest(), build}
  const {game, id, width, height} = record
  const envelope = value => Buffer.from(JSON.stringify({record:value, checksum:checksum(JSON.stringify(value))}))
  const bytes = envelope(record)
  const manifest = codec.decode(bytes, game, id)
  assert.deepEqual(codec.encode(manifest), bytes)
  assert.deepEqual(manifestCodec.encode(manifest), bytes)
  assert.equal(retired.has(game.system), false)
  assert.equal(fingerprintId(build), checksum(JSON.stringify([build.adapter, build.revision, build.patch,
    build.abi, build.serialization, build.options])))
  const {payloads} = capture()
  const shot = generationSnapshot({manifest, payloads}, {id, hash:checksum(bytes)}, retired.saveProfile)
  const info = {width, height, clock:true, build, maxStateBytes:gbaMax.state}
  const wrong = {...build, options:checksum('other')}
  assert.throws(() => codec.decode(envelope({...record, build:wrong}), game, id), {code:'EINCOMPATIBLE'})
  assert.throws(() => verifySnapshot({...shot, build:wrong}, game, info, retired.saveProfile), {code:'EINCOMPATIBLE'})
  const foreign = {...record, build:{...build, serialization:build.serialization + 1}}
  assert.deepEqual(manifestCodec.decode(envelope(foreign), game, id), foreign)
  assert.throws(() => positionReader(build).route({game}, foreign), {code:'EINCOMPATIBLE'})
  const {clock: omitted, ...withoutClock} = payloads
  for (const clock of [true, false]) {
    const source = clock ? shot : sealSnapshot({...shot, clock:'none', payloads:withoutClock}, retired.saveProfile)
    verifySnapshot(source, game, {...info, clock}, retired.saveProfile)
    assert.throws(() => verifySnapshot({...source, build:wrong}, game, {...info, clock, build:wrong},
      retired.saveProfile), {code:'EINCOMPATIBLE'})
  }
  assert.throws(() => codec.decode(envelope({...record, cartridge:'sram'}), game, id), /cartridge/)
  assert.throws(() => sealSnapshot({...shot, cartridge:'sram'}, retired.saveProfile), {code:'ECHECKPOINT'})
})

const alternate = {width:256, height:144, aspect:4/3, fps:50, sampleRate:48000, channels:2}

for (const version of [1, 2]) test('v' + version + ' preserves the frozen mode through previews and reopen', t => {
  const {dir} = storageFixture(t)
  const {profile:fixed, defaultBuild:build} = v2Registry.resolve('gba')
  const profile = version === 1 ? fixed : systemProfile({...fixed, save:fixed.save, modes:[fixed, alternate]})
  if (version === 2) {
    const maxima = {...fixed.save.maxima, frame:alternate.width * alternate.height * 4 - 1}
    assert.throws(() => systemProfile({...fixed, modes:[alternate], save:{...fixed.save, maxima}}), /frame limit/)
  }
  const registry = createRegistry([{profile, builds:[build], factory:'fixture', bridge:null}])
  const lookup = registry.saveProfile
  const positions = positionReader(build, undefined, lookup)
  const rom = clockRom()
  const game = profile.identify(rom)
  const path = join(dir, 'Test.gba')
  fs.writeFileSync(path, rom)
  const lock = lockGame(game, dir)
  t.after(() => lock.close())
  const mode = version === 1 ? timing(fixed) : {...alternate, fps:50.001, aspect:alternate.aspect + 0.00001}
  const {width, height} = mode
  const source = {...savedMoment(build, 42, {clock:true}), game, width, height}
  source.payloads.state.writeUInt32LE(crc32(rom), 8)
  source.payloads.frame = Buffer.alloc(width * height * 4, 255)
  const session = {capture:() => source, describe:() => mode}
  const shot = captureMoment(session, source, lookup)
  const stage = prepareGenerationV2(shot, true, game, positions)
  const expected = Object.fromEntries(Object.entries(source.payloads).map(([part, bytes]) => [part, checksum(bytes)]))
  for (const bytes of Object.values(source.payloads)) bytes[0] ^= 1
  const ref = stage(lock)
  const index = checkpointIndex(emptyIndexV2(game), build, ref)
  index.slots[0] = {name:'Saved', locked:false, ref}
  fs.writeFileSync(join(lock.dir, 'game.json'), indexV2Codec.encode(index))

  const preview = libraryPreviewV2(inspectIndexesV2, positions, {registry}).read({root:dir, row:{game, path}})
  assert.equal(preview.action, 'Resume')
  const slot = readSlotsV2(lock, positions).slots[0]
  for (const frame of [preview.frame, preview.thumbnails[1], slot]) {
    assert.deepEqual(timing(frame), mode)
    assert.equal(checksum(frame.pixels ?? frame.frame), expected.frame)
  }
  const data = positions.read(lock.dir, index)
  const {manifest, payloads} = data
  const reopened = generationSnapshot(data, ref, lookup)
  assert.equal(manifest.version, version)
  assert.equal(manifest.frameNumber, 42)
  assert.deepEqual(reopened.hashes, expected)
  assert.equal(manifest.payloads.frame.encoding, 'deflate')
  assert.equal(manifest.payloads.frame.decoded, width * height * 4)
  if (version === 1) {
    for (const value of [shot, manifest, reopened])
      for (const key of ['aspect', 'fps', 'sampleRate', 'channels']) assert.ok(!Object.hasOwn(value, key))
    assert.throws(() => manifestCodec.encode({...manifest, version:2, ...mode}), /Invalid save/)
    return
  }
  for (const value of [shot, manifest, reopened]) assert.deepEqual(timing(value), mode)
  assert.throws(() => captureMoment({...session, describe:() => fixed}, source, lookup), /dimensions/)
  const codec = manifestCodecFor(lookup)
  for (const corrupt of [
    m => { delete m.channels }, m => m.extra = true, m => m.version = 1,
    m => m.fps = fixed.fps, m => m.aspect = fixed.aspect, m => m.sampleRate = fixed.sampleRate,
    m => m.payloads.frame.decoded++, m => m.payloads.state.stored = gbaMax.state + 1,
    m => m.payloads.clock.encoding = 'deflate', m => m.payloads.frame.storedHash = 'bad'
  ]) {
    const record = structuredClone(manifest)
    corrupt(record)
    const bytes = Buffer.from(JSON.stringify({record, checksum:checksum(JSON.stringify(record))}))
    assert.throws(() => codec.decode(bytes, game, ref.id), /Invalid save/)
  }
  const changed = {...payloads, frame:source.payloads.frame}
  assert.throws(() => generationSnapshot({manifest, payloads:changed}, ref, lookup), {code:'ECHECKPOINT'})
})

function measure(max, part, bytes, limit) {
  assert.ok(bytes > 0 && bytes <= limit, part + ' size ' + bytes)
  max[part] = Math.max(max[part] ?? 0, bytes)
}

// Exercise both declarations with a valid envelope checksum. The live writer
// must also refuse an actual oversized capture before consuming a sequence.
function rejectExcess(manifest, shot, maxima, submit) {
  for (const [part, bytes] of Object.entries(shot.payloads)) {
    for (const bound of new Set([bytes.length, maxima[part], ceilings[part]])) {
      for (const field of ['stored','decoded']) {
        const record = structuredClone(manifest)
        record.payloads[part][field] = bound + 1
        const envelope = Buffer.from(JSON.stringify({record, checksum:checksum(JSON.stringify(record))}))
        assert.throws(() => manifestCodec.decode(envelope, shot.game, manifest.id), /Invalid save/)
      }
      const payloads = {...shot.payloads, [part]:Buffer.alloc(bound + 1)}
      assert.throws(() => submit({...shot, payloads}), /Invalid save/)
    }
  }
}

function checkBanks(core, shot, size, tag) {
  const {state, battery, clock} = shot.payloads
  const log = handheldLog(state.subarray(0x4400))
  assert.equal(log.model, shot.game.system === 'gb' ? 'dmg' : 'cgb')
  assert.equal(log.banks.length, size / 8192)
  if (size) {
    const ram = battery ?? state.subarray(0x11800)
    assert.deepEqual(core.readMemory(), ram)
    for (const [i, pair] of log.banks.entries()) {
      assert.deepEqual(pair, [tag | i, (tag | i) ^ 255])
      assert.deepEqual([ram[i * 8192], ram[(i + 1) * 8192 - 1]], pair)
    }
  }
  if (clock) assert.deepEqual(log.clock, {seconds:37, minutes:0, hours:0, days:0, halt:true, carry:true})
}

async function checkDamage(io, lock, positions, current, previous, prior, shot) {
  const before = io.snapshot()
  const open = () => saveWriterV2(lock, {compress:true, positions})
  const writer = open()
  const status = writer.status()
  const submit = snapshot => writer.submit({...status, kind:'autosave', sequence:1, snapshot})
  const {game, payloads} = shot
  const other = game.system === 'gb' ? 'gbc' : 'gb'
  assert.throws(() => submit({...shot, game:{...game, system:other}}), {code:'EIDENTITY'})
  const state = Buffer.from(payloads.state)
  state[8] ^= 0x80
  assert.throws(() => submit({...shot, payloads:{...payloads, state}}), {code:'EIDENTITY'})
  if (payloads.clock) {
    const clock = Buffer.from(payloads.clock)
    clock[21] ^= 1 // Disagree with the serialized latch.
    assert.throws(() => submit({...shot, payloads:{...payloads, clock}}), {code:'ECLOCK'})
  }
  assert.deepEqual(writer.status(), status)
  assert.deepEqual(io.snapshot(), before)
  for (const part of Object.keys(payloads)) {
    const path = join(lock.dir, 'generations', current.automatic.ref.id, filenames[part])
    const bytes = fs.readFileSync(path)
    const corrupt = Buffer.from(bytes)
    corrupt[corrupt.length - 1] ^= 1
    for (const bad of [corrupt, Buffer.concat([bytes, Buffer.of(0)])]) {
      const live = open()
      try {
        fs.writeFileSync(path, bad)
        const damaged = io.snapshot()
        assert.equal(inspectRecoveryV2(lock, positions).reason, 'damaged-checkpoint')
        assert.throws(open, /generation payload|oversized/)
        await assert.rejects(live.submit({...live.status(), kind:'autosave', sequence:1, snapshot:prior}),
          /generation payload|oversized/)
        assert.deepEqual(positions.read(lock.dir, previous).payloads, prior.payloads)
        assert.deepEqual(io.snapshot(), damaged)
      } finally { fs.writeFileSync(path, bytes) }
    }
  }
  assert.deepEqual(io.snapshot(), before)
}

function checkPortable(root, lock, positions, rom, saved) {
  const files = portableSavesV2(lock, {positions, readRom:() => rom})
  const choice = files.inspect()
  const {battery, clock} = saved.payloads
  assert.equal(choice.canTravel, !!battery && !clock)
  const copy = kind => files.exportSave({choice, kind, destination:join(root, kind), confirmed:'export'})
  assert.deepEqual(readBackup(copy('checkpoint').destination).payloads, saved.payloads)
  const result = copy('cartridge')
  if (!choice.canTravel) {
    assert.equal(result.status, 'unavailable')
    assert.equal(fs.existsSync(join(root, 'cartridge')), false)
    return
  }
  assert.deepEqual(readBackup(result.destination).battery, battery)
  assert.ok(files.incoming(choice, result.destination).verified)
  fs.appendFileSync(join(result.destination, filenames.battery), Buffer.of(0))
  assert.equal(files.incoming(choice, result.destination).verified, false)
}

// Exercise the scheduler separately from direct submit timings. Use the
// in-process v2 worker channel from transition.test.mjs and a fresh store.
async function checkCadence(root, game, core) {
  const {port1, port2} = new MessageChannel()
  port1.once('close', () => port1.emit('exit', 0))
  port1.terminate = () => port1.close()
  const saves = await checkpointService(core, {root, game, session:'cadence', launch(options) {
    void runStorageWorkerV2(port2, options, v2Registry)
    return port1
  }})
  try {
    const frameNumber = Math.floor(5 * core.describe().fps)
    for (let i = 0; i < frameNumber; i++) core.step()
    assert.equal(saves.automatic({frameNumber, activeMs:4999}), undefined)
    assert.equal(saves.status().sequence, 0)
    assert.equal((await saves.automatic({frameNumber, activeMs:5000})).outcome, 'committed')
    assert.equal(saves.status().nextSave, 10000)
  } finally { await saves.close({abandon:true}) }
}

for (const system of expectedSystems) test(system + ' v2 commit, retained history and restart', async t => {
  const {openCandidateAdapter} = await import('../../../src/systems/mgba/load.mjs')
  const gba = system === 'gba'
  const maxima = gba ? gbaMax : gbMax
  const stored = {}, decoded = {}, records = {}
  const build = v2Registry.resolve(system).defaultBuild
  assert.deepEqual(saveProfile(system, build).maxima, maxima)
  const positions = positionReader(build)
  for (const spec of gba ? gbaCases : gbCases) {
    const {id, size, timer, volatile = 0} = spec
    const rom = gba ? (timer ? clockRom() : cartridgeRom(id)) : handheld({...spec, model:'dual'})
    const {game, identity, profile} = v2Registry.prepareBoundary({system, rom})
    const io = storageFixture(t)
    let now = 1700000000000
    const boot = () => openCandidateAdapter(identity, rom, {civilTime:() => now})
    const writerFor = () => saveWriterV2(lock, {positions, compress:true})
    const reopen = () => {
      core.close()
      lock.close()
      lock = lockGame(game, io.dir)
      const data = positions.read(lock.dir, ownedIndexesV2(lock).current)
      const saved = generationSnapshot(data, data.ref, v2Registry.saveProfile)
      assert.deepEqual(saved.payloads, recent[0].shot.payloads)
      core = boot()
      assert.equal(checksum(core.restore(saved).pixels), saved.hashes.frame)
      if (size) assert.deepEqual(core.readMemory(), saved.payloads.battery)
      if (!gba) assert.deepEqual(core.capture().payloads, saved.payloads)
      return saved
    }

    const count = timer && process.env.TAMES_RETENTION_STRESS === '1' ? 10000 : 4
    const stateBytes = gba ? 0x61000 + (size ? 64 : 48) + size : 0x11800 + volatile
    const bound = 10 * (limits.manifest + stateBytes + maxima.frame + size + (timer ? maxima.clock : 0))
      + 3 * limits.index + 32
    const recent = [], commitMs = []
    let core, lock, pin, highBytes = 0
    try {
      lock = lockGame(game, io.dir)
      let writer = writerFor()
      core = boot()
      for (let i = 0; i < 16; i++) core.step()
      if (!gba && timer) {
        const seed = core.capture()
        seed.payloads.clock[16] = 37
        seed.payloads.clock[20] = 0xc0 // Halt and carry. The next guest latch observes both.
        core.restore(sealSnapshot(seed, v2Registry.saveProfile))
      }
      for (let n = 0; n <= count; n++) {
        if (n === count) {
          reopen()
          writer = writerFor()
          if (!gba && timer) now += 86400000
        }
        const key = gba ? (n === count ? 'a' : null) : (n % 2 ? 'b' : 'a')
        for (let i = 0; i < 4; ++i) core.step(key ? [key] : [])
        const frameNumber = 20 + n * 4
        const shot = timedCapture(core.capture(), {frameNumber, activeMs:Math.round(frameNumber * 1000 / profile.fps),
          capturedAt:now})
        assert.equal(shot.payloads.state.length, stateBytes)
        assert.equal(shot.payloads.frame.length, maxima.frame)
        assert.equal(shot.payloads.battery?.length ?? 0, size)
        assert.equal(shot.payloads.clock?.length ?? 0, timer ? maxima.clock : 0)
        assert.deepEqual([shot.width,shot.height], gba ? [240,160] : [160,144])
        if (!gba) {
          assert.equal(shot.cartridge, volatile ? 'mbc5' : id)
          checkBanks(core, shot, size + volatile, key === 'a' ? 0x40 : 0x80)
        }
        if (gba && size && n === count) assert.equal(shot.payloads.battery[1], 0x3c)
        const status = writer.status()
        const request = {...status, kind:'autosave', sequence:status.sequence + 1, snapshot:shot}
        const start = performance.now()
        const receipt = await writer.submit(request)
        const elapsed = performance.now() - start
        assert.ok(Number.isFinite(elapsed) && elapsed > 0)
        commitMs.push(elapsed)
        assert.equal(receipt.outcome, 'committed')
        assert.equal(receipt.cleanup, 'complete')
        assert.equal(receipt.revision, n ? n + 2 : 1)
        const {current, previous} = ownedIndexesV2(lock)
        const {ref} = current.automatic
        assert.equal(current.revision, receipt.revision)
        assert.deepEqual(current.histories, [{fingerprint:identity.buildId, current:ref, previous:recent[0]?.ref ?? null}])
        if (n) {
          assert.deepEqual(current.fallback, previous.automatic)
          assert.deepEqual(current.slots[3], pin.slot)
        }
        const {manifest, payloads} = positions.read(lock.dir, current)
        assert.equal(manifest.frameNumber, frameNumber)
        assert.deepEqual(payloads, shot.payloads)
        const folder = join(lock.dir, 'generations')
        const fileSize = name => fs.statSync(join(folder, ref.id, name)).size
        measure(records, 'manifest', fileSize('manifest.json'), limits.manifest)
        for (const name of ['game.json', ...(previous ? ['game.previous.json'] : [])])
          measure(records, name, fs.statSync(join(lock.dir, name)).size, limits.index)
        for (const [part, bytes] of Object.entries(payloads)) {
          const length = fileSize(filenames[part])
          assert.equal(manifest.payloads[part].stored, length)
          assert.equal(manifest.payloads[part].decoded, bytes.length)
          measure(stored, part, length, bytes.length)
          measure(decoded, part, bytes.length, maxima[part])
        }
        recent.unshift({ref, shot})
        if (recent.length > 3) recent.pop()
        if (!n) {
          const before = io.snapshot()
          const state = writer.status()
          rejectExcess(manifest, shot, maxima, snapshot => writer.submit({...request, ...state, sequence:2, snapshot}))
          assert.deepEqual(writer.status(), state)
          assert.deepEqual(io.snapshot(), before)
          pin = {shot, slot:{ref, name:'Keep', locked:true}}
          publishIndexV2(lock, current, {...current, revision:2, slots:[null,null,null,pin.slot]})
          writer = writerFor()
        }
        const retained = new Set([pin.slot.ref.id, ...recent.map(item => item.ref.id),
          ...[current, previous].flatMap(copy => (copy?.autosaves ?? []).map(entry => entry.ref.id))])
        assert.deepEqual(fs.readdirSync(folder).sort(), [...retained].sort())
        if (n % 100 === 0 || n === count || count === 4) {
          const bytes = io.snapshot().reduce((sum, [,data]) => sum + (data?.length ?? 0), 0)
          highBytes = Math.max(highBytes, bytes)
          assert.ok(bytes <= bound)
        }
      }

      const saved = reopen()
      const {current, previous} = ownedIndexesV2(lock)
      assert.deepEqual(previous.fallback.ref, recent[2].ref)
      for (const {ref,shot} of recent) assert.deepEqual(readGeneration(lock, ref).payloads, shot.payloads)
      assert.deepEqual(positions.read(lock.dir, current, 4).payloads, pin.shot.payloads)
      if (!gba) {
        await checkDamage(io, lock, positions, current, previous, recent[1].shot, recent[0].shot)
        checkPortable(io.root, lock, positions, rom, saved)
      }
      core.close()
      core = boot()
      const {state, frame, ...cartridge} = saved.payloads
      assert.deepEqual(core.seedCartridge(saved), cartridge)
      if (timer) await checkCadence(storageFixture(t).dir, game, core)
      if (!gba) {
        for (let i = 0; i < 12; ++i) core.step()
        if (volatile) assert.deepEqual(core.readMemory(), Buffer.alloc(volatile, 255))
        else checkBanks(core, core.capture(), size, 0x40)
      }
      t.diagnostic(JSON.stringify({system, id, postPin:count, retained:fs.readdirSync(join(lock.dir,'generations')).length,
        bound, highBytes, commitMs:count === 4 ? commitMs :
          {first:commitMs[0], last:commitMs.at(-1), max:Math.max(...commitMs)}}))
    } finally { core?.close(); lock?.close({abandon:true}) }
  }
  assert.deepEqual(decoded, maxima)
  t.diagnostic(JSON.stringify({system, build:positions.destination, ceilings, maxima, stored, decoded, records}))
})
