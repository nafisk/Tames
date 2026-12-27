import assert from 'node:assert/strict'
import {fork} from 'node:child_process'
import {fileURLToPath} from 'node:url'
import fs, {readFileSync} from 'node:fs'
import {basename, join} from 'node:path'
import {test} from 'node:test'
import {boundaryIdentity, checksum, fingerprintId} from '../../../src/contracts/records.mjs'
import {generationSnapshot, timedCapture} from '../../../src/contracts/snapshot.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {prepareGenerationV2} from '../../../src/data/storage/generation.mjs'
import {positionReader, readGeneration} from '../../../src/data/storage/read.mjs'
import {decodeLegacy} from '../../../src/data/upgrade/legacy.mjs'
import {readGba} from '../../../src/systems/identity.mjs'
import {candidateBuild, compatibleSources, expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'
import {gameKey} from '../../../src/data/library/catalog.mjs'
import {frameDelivery} from '../../../src/runtime/frames.mjs'
import {openAdapter, openCandidateAdapter, loadCandidateAdapter} from '../../../src/systems/mgba/load.mjs'
import {decodeCheckpoint} from '../../../src/systems/mgba/state.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {createV1, inputs} from '../../fixtures/v1.mjs'
import {archivedPlayer} from '../../fixtures/archived-v1.mjs'
import {createV1Homes} from '../../fixtures/v1-homes.mjs'
import {reconcileGame} from '../../../src/data/launch.mjs'
import {openSettings} from '../../../src/data/settings.mjs'
import {ownedIndexesV2} from '../../../src/data/storage/index.mjs'
import {candidateRecovery} from '../../../src/app/recovery.mjs'
import {trialService, upgradeAutomatic} from '../../../src/data/storage/trial.mjs'
import {beginUpgrade} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters} from '../../../src/data/upgrade/guards.mjs'
import {inventoryTree} from '../../../src/data/upgrade/inventory.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'
import {openWriter} from '../../../src/data/upgrade/replay.mjs'
import {sealSnapshot, verifySealedHome} from '../../../src/data/upgrade/snapshot.mjs'
import {receiveTrial, runTrial} from '../../../src/runtime/trial.mjs'

for (const style of [0, 1, 2, 3]) {
  test(`archived flat style ${style} restores the saved and next frames`, async t => {
    const flat = await createV1(t, style)
    const {rom, identity: game} = readGba(flat.path)
    assert.equal(game.digest, flat.id)
    const read = ext => readFileSync(join(flat.dir, flat.id + ext))
    const checkpoint = read('.json'), battery = read('.srm')
    const record = JSON.parse(checkpoint)
    assert.equal(record.style, style)
    assert.equal(record.game.build, expectedBuild.revision)
    assert.equal(Object.hasOwn(record.game, 'fingerprint'), false)
    assert.deepEqual(battery, flat.saved.ram)

    for (const [build, open] of [[expectedBuild, openAdapter], [candidateBuild, openCandidateAdapter]]) {
      await t.test('ABI ' + build.abi, t => {
        assert.throws(() => decodeCheckpoint({...record.game, build: '0'.repeat(40)}, build), /different mGBA build/)
        // decodeLegacy seals the raw decodeCheckpoint result for this destination.
        const {snapshot, source, preferences, frameNumber, activeMs} = decodeLegacy(game, checkpoint, battery, build)
        assert.deepEqual(source, {digest: flat.id, checkpoint: checksum(checkpoint), battery: checksum(battery)})
        assert.deepEqual(preferences, {layout: 'integer', smooth: true, statusRow: false, muted: true, volume: 70})
        assert.deepEqual(snapshot.build, build)
        const lock = lockGame(game, storageFixture(t).dir)
        let player
        try {
          const capture = timedCapture(snapshot, {frameNumber, activeMs, capturedAt: 1000})
          const ref = prepareGenerationV2(capture, false, game, positionReader(build))(lock)
          const generation = readGeneration(lock, ref)
          assert.equal(generation.manifest.frameNumber, flat.saved.frames)
          const saved = generationSnapshot(generation, ref)
          assert.deepEqual(saved, snapshot)
          player = open(boundaryIdentity(game, build), rom)
          function compare(frame, expected) {
            const pixels = expected.pixels.map(value => value | 0xff000000)
            assert.deepEqual(frame.pixels, pixels)
            const {payloads} = player.capture()
            assert.deepEqual(payloads.frame, Buffer.from(pixels.buffer))
            assert.deepEqual(payloads.battery, expected.ram)
          }
          compare(player.restore(saved), flat.saved)
          compare(player.step(inputs[0] ? ['a'] : []), flat.trace[0])
        } finally {
          player?.close()
          lock.close()
        }
      })
    }
    assert.deepEqual(read('.json'), checkpoint)
    assert.deepEqual(read('.srm'), battery)
  })
}

async function upgradeHomes(t) {
  const archive = await archivedPlayer(t)
  const homes = []
  // Restore guarded parents before fixture cleanup if preparation fails.
  t.after(() => {
    for (const {dir} of homes) for (const name of ['games/gba','roms/gba']) {
      const folder = join(dir,name)
      if (fs.existsSync(folder)) fs.chmodSync(folder,0o700)
    }
  })
  const sources = await createV1Homes(t,archive)
  fs.chmodSync(join(sources.mixed.dir,basename(sources.mixed.path)),0o600)
  for (const name of ['manual','clock','mixed']) {
    const home = sources[name]
    const {game,path} = home
    const dir = fs.realpathSync(home.dir)
    const old = archive.locks.lockGame(game,dir)
    let prior, settings
    try {
      prior = archive.index.initializeIndex(old)
      settings = archive.settings.openSettings({lock:old}).edit('user','volume',37)
      assert.equal(settings.temporaryOnly,false)
    } finally { old.close() }
    homes.push({...home,name,dir,prior})
    const [{fingerprint,current:ref}] = prior.histories
    if (name === 'mixed') {
      assert.notDeepEqual(ref,prior.migration.ref)
      // Release the owner at the sealed boundary and let openWriter resume.
      const lease = preparationLease(dir)
      try { sealSnapshot(guardWriters(beginUpgrade(lease))) }
      finally { lease.close() }
    }
    let first
    for (let pass=0;pass<2;pass++) {
      const writer = await openWriter(dir)
      try {
        const {lock,migration} = await reconcileGame(writer,game,path,trialService(runTrial))
        const {current} = ownedIndexesV2(lock)
        assert.deepEqual(current.automatic,{fingerprint,ref})
        assert.deepEqual(current.slots,[...prior.slots,null])
        assert.deepEqual(current.undo,prior.undo)
        assert.deepEqual(openSettings({lock}).describe(),settings)
        if (name === 'mixed') {
          assert.deepEqual(migration.current,ref)
          assert.deepEqual(current.migration,{...prior.migration,phase:'verified',revision:current.revision})
        }
      } finally { writer.close({abandon:true}) }
      if (pass === 0) {
        const marker = JSON.parse(fs.readFileSync(join(dir,'format.json')))
        assert.equal(verifySealedHome(dir,marker.snapshot),true)
        first = inventoryTree(dir)
      } else assert.deepEqual(inventoryTree(dir),first)
    }
  }
  return homes
}

const systems = createRegistry([loadCandidateAdapter().descriptor])
function run(request) {
  const root = fileURLToPath(new URL('../../../', import.meta.url))
  const entry = 'tests/fixtures/compatibility-trial.mjs'
  const paths = [entry, 'src/runtime/trial.mjs', 'src/contracts/', 'src/systems/', '.native/']
  const child = fork(join(root, entry), [], {
    env:{}, cwd:join(root, 'src/systems'), serialization:'advanced', stdio:['ignore','ignore','ignore','ipc'],
    execArgv:['--permission','--experimental-ffi','--allow-ffi',
      ...paths.map(path => '--allow-fs-read=' + join(root, path))]
  })
  return receiveTrial(child, request)
}

async function present(picture) {
  let pending
  const delivery = frameDelivery({
    paneRevision:3,
    request(action, message) {
      pending = message
      const {session, branch, geometry, sequence, kind, epoch, paneRevision, ticket} = message
      return {action, session, branch, geometry, sequence, kind, epoch, paneRevision, ticket,
        columns:120, rows:36, accepts:true, submitted:true, tiny:false}
    }
  })
  const target = delivery.bind({...picture, geometry:3})
  const receipt = await delivery.offer(target, {...picture, ticket:1, pane:{epoch:3}}, 'first')
  return {pending, receipt}
}

function replay(data, point, rom, build, open) {
  const source = generationSnapshot(data, data.ref)
  const player = open(boundaryIdentity(source.game, build), rom, {civilTime:() => Date.UTC(2026,10,15,12)})
  function compare(frame, expected) {
    const captured = player.capture()
    assert.equal(fingerprintId(captured.build), fingerprintId(build))
    assert.equal(checksum(frame.pixels), checksum(expected.payloads.frame))
    for (const part of ['frame','battery','clock'])
      assert.deepEqual(captured.payloads[part], expected.payloads[part], part)
  }
  try {
    compare(player.restore(source), point.saved)
    if (point.next) compare(player.step(['a']), point.next)
  } finally { player.close() }
}

test('only proven GBA fingerprints have directed restore paths', () => {
  const installed = fingerprintId(expectedBuild), next = fingerprintId(candidateBuild)
  const routes = id => compatibleSources('gba', id).map(x => x.fingerprint)
  assert.deepEqual(routes(installed), [installed])
  assert.deepEqual(routes(next), [installed, next])
  assert.deepEqual(compatibleSources('gb', next), [])
  for (const field of ['patch', 'options', 'revision', 'abi', 'serialization']) {
    const prior = candidateBuild[field]
    const value = typeof prior === 'number' ? prior + 1 : '0'.repeat(prior.length)
    assert.deepEqual(routes(fingerprintId({...candidateBuild, [field]:value})), [])
  }
})

test('upgrade the active position only after a matching first frame', async t => {
  const homes = await upgradeHomes(t)
  for (const home of homes) await t.test(home.name, async () => {
    const rom = readFileSync(home.path)
    let writer = await openWriter(home.dir)
    try {
      const lock = writer.claim({games:[home.game]}).sessions.get(gameKey(home.game))
      const index = () => ownedIndexesV2(lock).current
      const before = index()
      const settings = openSettings({lock}).describe()
      const positions = positionReader(candidateBuild)
      const read = target => positions.read(lock.dir, index(), target)
      const source = read()
      const migration = before.migration?.ref
      const pin = migration && readGeneration(lock, migration)
      for (const [build, open] of [[expectedBuild, openAdapter], [candidateBuild, openCandidateAdapter]]) {
        replay(source, home.automatic, rom, build, open)
        for (const [i, point] of home.slots.entries()) replay(read(i+1), point, rom, build, open)
        if (home.before) replay(read('undo'), {saved:home.before}, rom, build, open)
      }
      const upgrade = overrides => upgradeAutomatic(lock, {systems, rom, run, present, ...overrides})
      const original = inventoryTree(home.dir)
      if (home.name === 'manual') {
        const saved = generationSnapshot(source, source.ref)
        const unknown = {...saved, build:{...saved.build, options:'0'.repeat(64)}}
        const wrong = structuredClone(saved)
        wrong.payloads.state[8] ^= 1
        wrong.hashes.state = checksum(wrong.payloads.state)
        for (const [input, code] of [[unknown, 'EINCOMPATIBLE'], [wrong, 'EIDENTITY']]) {
          const player = openCandidateAdapter(boundaryIdentity(home.game, candidateBuild), rom)
          try { assert.throws(() => player.restore(input), {code}) }
          finally { player.close() }
        }
        await assert.rejects(upgrade({run:async request => {
          const reply = await run(request)
          reply.ticket.operation = 'stale'
          return reply
        }, present:assert.fail}), {code:'ESTALE'})
        await assert.rejects(upgrade({present:async picture => {
          picture.frame.pixels[0] ^= 1
          return present(picture)
        }}), {code:'ESTALE'})
        assert.deepEqual(inventoryTree(home.dir), original)
      }
      for (const bad of [{submitted:false}, {branch:'other'}, {tiny:true}, {ticket:2}]) {
        await assert.rejects(upgrade({present:async picture => {
          const proof = await present(picture)
          Object.assign(proof.receipt, bad)
          return proof
        }}), {code:'ESTALE'})
        assert.deepEqual(inventoryTree(home.dir), original)
      }
      assert.equal((await upgrade()).outcome, 'committed')
      const after = index()
      assert.equal(after.revision, before.revision + 1)
      assert.deepEqual(after.fallback, before.automatic)
      assert.deepEqual(after.histories[0], before.histories[0])
      assert.equal(after.automatic.fingerprint, fingerprintId(candidateBuild))
      assert.notEqual(after.automatic.ref.id, source.ref.id)
      assert.throws(() => positionReader(expectedBuild).read(lock.dir, after), {code:'EINCOMPATIBLE'})
      const dest = read()
      assert.equal(dest.manifest.parent, source.ref.id)
      for (const field of ['frameNumber', 'activeMs', 'capturedAt'])
        assert.equal(dest.manifest[field], source.manifest[field])
      replay(dest, home.automatic, rom, candidateBuild, openCandidateAdapter)
      const committed = inventoryTree(home.dir)
      for (let retry=0; retry<2; retry++) {
        assert.equal((await upgrade({run:assert.fail, present:assert.fail})).outcome, 'unchanged')
        assert.deepEqual(inventoryTree(home.dir), committed)
        for (const key of ['slots','undo','preReset','migration'])
          assert.deepEqual(index()[key], before[key])
        if (pin) assert.deepEqual(readGeneration(lock, migration), pin)
        assert.deepEqual(openSettings({lock}).describe(), settings)
      }
      if (home.name === 'manual') {
        writer.close()
        const press = (page,name) => page.handle({type:'ui',key:{name}})
        const destination = join(storageFixture(t).root,'earlier')
        const page = await candidateRecovery({root:home.dir,entry:{game:home.game,path:home.path},systems,run,present})
        try {
          press(page,'down')
          const field = press(page,'return')
          await field.handle({type:'paste',text:destination})
          const confirm = await press(field,'return')
          press(confirm,'down')
          const restored = await press(confirm,'return')
          assert.equal(restored.recovered,true)
          assert.equal(fs.realpathSync(restored.backup),fs.realpathSync(destination))
        } finally { await page.close() }
        writer = await openWriter(home.dir)
        const next = writer.claim({games:[home.game]}).sessions.get(gameKey(home.game))
        const current = ownedIndexesV2(next).current
        const recovered = positions.read(next.dir,current)
        assert.equal(recovered.source,fingerprintId(candidateBuild))
        assert.equal(recovered.manifest.parent,source.ref.id)
        assert.equal(recovered.manifest.frameNumber,source.manifest.frameNumber)
        assert.deepEqual(current.fallback,before.automatic)
        assert.deepEqual(current.slots,after.slots)
        assert.deepEqual(current.undo,after.undo)
        replay(recovered,home.automatic,rom,candidateBuild,openCandidateAdapter)
      }
    } finally { writer.close({abandon:true}) }
  })
})
