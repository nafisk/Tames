import assert from 'node:assert/strict'
import {candidateTrial as run} from '../../fixtures/candidate-trial.mjs'
import fs, {readFileSync} from 'node:fs'
import {basename, join} from 'node:path'
import {test} from 'node:test'
import {pathToFileURL} from 'node:url'
import {Worker} from 'node:worker_threads'
import {crc32} from 'node:zlib'
import {boundaryIdentity, checksum, fingerprintId} from '../../../src/contracts/records.mjs'
import {generationSnapshot, timedCapture, candidateBuild, compatibleSources, expectedBuild, gbBuild}
  from '../../../src/systems/mgba/compat.mjs'
import {lockGame} from '../../../src/data/lock.mjs'
import {prepareGenerationV2} from '../../../src/data/storage/generation.mjs'
import {positionReader, readGeneration} from '../../../src/data/storage/read.mjs'
import {inspectRecoveryV2, readResumeV2} from '../../../src/data/storage/recovery.mjs'
import {saveWriterV2} from '../../../src/data/storage/writer.mjs'
import {libraryPreviewV2} from '../../../src/data/library/preview.mjs'
import {decodeLegacy} from '../../../src/data/upgrade/legacy.mjs'
import {readGba} from '../../../src/systems/identity.mjs'
import {createRegistry} from '../../../src/systems/registry.mjs'
import {gb, gbc} from '../../../src/systems/gb-profile.mjs'
import {editCatalogV2, gameKey, peekCatalogV2} from '../../../src/data/library/catalog.mjs'
import {libraryEntryV2} from '../../../src/data/library/catalog-records.mjs'
import {verifyManagedOwnership} from '../../../src/data/library/managed.mjs'
import {hashPrivateFile} from '../../../src/data/files.mjs'
import {decodePreferenceRecord, preferenceFiles, storePreferencesV2} from '../../../src/data/preferences.mjs'
import {recordOpenV2} from '../../../src/data/storage/activity.mjs'
import {copyHome, copyOlderGames} from '../../../src/data/upgrade/copy-home.mjs'
import {launchPagesV2} from '../../../src/app/library.mjs'
import {candidateSettings} from '../../../src/app/graphics-settings.mjs'
import {navigation} from '../../../src/app/routes.mjs'
import {handheld} from '../../fixtures/handhelds.mjs'
import {capture} from '../../fixtures/records.mjs'
import {frameDelivery} from '../../../src/runtime/frames.mjs'
import {openAdapter} from '../../fixtures/mgba.mjs'
import {openCandidateAdapter, loadCandidateAdapter} from '../../../src/systems/mgba/load.mjs'
import {decodeCheckpoint, validatePosition} from '../../../src/systems/mgba/state.mjs'
import {storageFixture} from '../../fixtures/storage.mjs'
import {createV1, inputs} from '../../fixtures/v1.mjs'
import {archivedPhase0, archivedPlayer} from '../../fixtures/archived-v1.mjs'
import {createV1Homes} from '../../fixtures/v1-homes.mjs'
import {changeFromLibraryV2, reconcileGame} from '../../../src/data/launch.mjs'
import {openSettings, resolveSettingsV2} from '../../../src/data/settings.mjs'
import {inspectIndexesV2, ownedIndexesV2} from '../../../src/data/storage/index.mjs'
import {candidatePosition, candidateRecovery} from '../../../src/app/recovery.mjs'
import {upgradeAutomatic} from '../../../src/data/storage/trial.mjs'
import {beginUpgrade} from '../../../src/data/upgrade/convert.mjs'
import {guardWriters} from '../../../src/data/upgrade/guards.mjs'
import {inventoryTree, releasedProfiles} from '../../../src/data/upgrade/inventory.mjs'
import {preparationLease} from '../../../src/data/upgrade/lease.mjs'
import {openCurrentWriter, openWriter, verifyFormat} from '../../../src/data/upgrade/replay.mjs'
import {offlineSeals, sealSnapshot, verifySealedHome} from '../../../src/data/upgrade/snapshot.mjs'
import {runTrial, trialService} from '../../fixtures/legacy-runner.mjs'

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
  const sources = await createV1Homes(t,archive,{only:['manual','clock','mixed']})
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
    homes.push({...home,name,dir,prior,settings})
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
        const {lock,migration} = await reconcileGame(writer,game,path,trialService(runTrial),expectedBuild)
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
const phase0Id = '208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341'
const positions = positionReader(candidateBuild)
const preview = libraryPreviewV2(inspectIndexesV2, positions)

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
  assert.equal(next, phase0Id)
  assert.equal(candidateBuild.abi, 4)
  const routes = id => compatibleSources('gba', id).map(x => x.fingerprint)
  assert.deepEqual(routes(installed), [installed])
  assert.deepEqual(routes(next), [installed, next])
  assert.deepEqual(compatibleSources('gb', next), [])
  assert.deepEqual(compatibleSources('gbc', next), [])
  for (const field of ['patch', 'options', 'revision', 'abi', 'serialization']) {
    const prior = candidateBuild[field]
    const value = typeof prior === 'number' ? prior + 1 : '0'.repeat(prior.length)
    assert.deepEqual(routes(fingerprintId({...candidateBuild, [field]:value})), [])
  }
})

test('GBA upgrades keep the active picture across archived and current players', async t => {
  const homes = await upgradeHomes(t)
  for (const home of homes) await t.test(`direct v1 upgrade after a matching first frame (${home.name})`, async () => {
    const rom = readFileSync(home.path)
    let writer = await openCurrentWriter(home.dir)
    try {
      const lock = writer.claim({games:[home.game]}).sessions.get(gameKey(home.game))
      const index = () => ownedIndexesV2(lock).current
      const before = index()
      const settings = openSettings({lock}).describe()
      const read = target => positions.read(lock.dir, index(), target)
      const source = read()
      const shown = preview.read({root:home.dir, row:home})
      assert.equal(shown.action, 'Resume')
      assert.deepEqual(shown.ref, source.ref)
      assert.equal(source.source, fingerprintId(expectedBuild))
      assert.equal(source.destination, phase0Id)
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
        writer = await openCurrentWriter(home.dir)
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

  const phase0 = archivedPhase0(t)
  const {withPhase0} = await phase0.load('tests/fixtures/phase-0.mjs')
  await t.test('confirmed library Load is the first write on Phase 0', () => withPhase0(firstLibraryLoad))
  await t.test('direct Phase 0 upgrade restores all seven positions', () => withPhase0(directPhase0))
  for (const home of homes.filter(home => home.name !== 'manual'))
    await t.test(`v1 through Phase 0 and back after newer play (${home.name})`, async t => {
      const dir = join(fs.realpathSync(storageFixture(t).root), 'sequence')
      fs.cpSync(join(home.dir, 'rollback/v1'), dir, {recursive:true})
      const copy = {...home, dir}
      const advanced = await play(phase0.source, copy, home.automatic.saved, 10)
      const latest = await play(join(import.meta.dirname, '../../..'), copy, advanced, 20)
      assert.equal(verifyFormat(dir,3),true)
      const sealed = inventoryTree(dir)
      const {openWriter:openArchived} = await phase0.load('src/data/upgrade/replay.mjs')
      await assert.rejects(openArchived(dir),{code:'ERECOVERY'})
      const released = copyHome(dir,dir+'-released')
      assert.equal(verifyFormat(released),true)
      await play(phase0.source,{...copy,dir:released},latest)
      assert.deepEqual(inventoryTree(dir),sealed)
      await checkPhase0(copy, async ({lock, index, resume, rom, view}) => {
        const prior = readGeneration(lock, index.fallback.ref)
        assert.equal(prior.manifest.parent, home.prior.histories[0].current.id)
        assert.deepEqual(prior.payloads, advanced.payloads)
        assert.equal(resume.manifest.parent, index.fallback.ref.id)
        assert.deepEqual(resume.payloads, latest.payloads)
        assert.deepEqual(index.slots, [...home.prior.slots, null])
        assert.deepEqual(index.undo, home.prior.undo)
        assert.deepEqual(openSettings({lock}).describe(), home.settings)
        if (home.prior.migration) {
          assert.deepEqual(index.migration, {...home.prior.migration, phase:'verified', revision:index.migration.revision})
          readGeneration(lock, index.migration.ref)
        }
        for (const [i, point] of home.slots.entries())
          replay(positions.read(lock.dir, index, i+1), point, rom, candidateBuild, openCandidateAdapter)
        if (home.before) {
          replay(positions.read(lock.dir, index, 'undo'), {saved:home.before}, rom, candidateBuild, openCandidateAdapter)
          await syntheticDestination(lock, index, rom)
          assert.equal(view().action, 'Recover')
        }
      })
    })
})

// Use the worker, adapter and trial runner from the same source, even when
// the two native fingerprints match. Compare the live picture before stepping.
async function play(source, {dir, game, path}, prior, second) {
  const load = file => import(pathToFileURL(join(source, 'src', file)))
  const {checkpointService} = await load('runtime/checkpoints.mjs')
  const runtime = await load('runtime/trial.mjs')
  const {trialOwner} = runtime
  const {runPlayerTrial} = runtime.runPlayerTrial ? runtime : await load('app/controller.mjs')
  const {openCandidateAdapter, probeCandidateBuild} = await load('systems/mgba/load.mjs')
  const {build, buildId} = probeCandidateBuild('gba')
  assert.equal(buildId, phase0Id)
  assert.deepEqual(build, candidateBuild)
  const saves = await checkpointService(null, {root:dir, game, build, session:'sequence',
    route:{direct:true, path, resume:true}, trials:trialOwner(runPlayerTrial),
    launch:workerData => new Worker(join(source, 'src/data/player-worker.mjs'), {workerData})})
  let player
  try {
    const {snapshot, frameNumber, activeMs} = saves.takeResume()
    assert.equal(frameNumber, prior.frameNumber)
    assert.equal(activeMs, prior.activeMs)
    assert.deepEqual(snapshot.build, prior.build)
    assert.deepEqual(snapshot.payloads, prior.payloads)
    assert.equal(saves.preparation.settings.choices.user.overrides.volume, 37)
    player = openCandidateAdapter(boundaryIdentity(game, build), readFileSync(path),
      {civilTime:() => Date.UTC(2026,10,15,12,0,second ?? 0)})
    assert.equal(checksum(player.restore(snapshot).pixels), checksum(prior.payloads.frame))
    const {payloads} = player.capture()
    for (const part of ['frame','battery','clock']) assert.deepEqual(payloads[part], prior.payloads[part], part)
    if (second === undefined) return
    saves.attach(player)
    assert.equal((await saves.publish({frameNumber, activeMs})).status, 'target')
    for (let i=0; i<8; i++) player.step([])
    const next = {...player.capture(), frameNumber:frameNumber+8, activeMs:activeMs+8*17}
    assert.notEqual(next.hashes.frame, checksum(prior.payloads.frame))
    assert.equal((await saves.detach(next, 'detach')).outcome, 'committed')
    return next
  } finally {
    player?.close()
    await saves.close({abandon:true})
  }
}

async function checkPhase0({dir, game, path}, check) {
  const writer = await openCurrentWriter(dir)
  try {
    const lock = writer.claim({games:[game], existing:true}).sessions.get(gameKey(game))
    const index = ownedIndexesV2(lock).current
    const rom = readFileSync(path)
    const view = () => preview.read({root:dir, row:{game, path}})
    assert.equal(view().action, 'Resume')
    const resume = readResumeV2(lock, positions, inspectRecoveryV2(lock, positions))
    assert.equal(resume.source, phase0Id)
    assert.deepEqual(view().ref, resume.ref)
    const before = inventoryTree(dir)
    for (let retry=0; retry<2; retry++) {
      const result = await upgradeAutomatic(lock, {systems, rom, run:assert.fail, present:assert.fail})
      assert.equal(result.outcome, 'unchanged')
      assert.deepEqual(inventoryTree(dir), before)
    }
    await check({lock, index, resume, rom, view})
  } finally { writer.close({abandon:true}) }
}

async function firstLibraryLoad({dir,copy:root,game,index}) {
  const original = inventoryTree(dir)
  const before = inventoryTree(root)
  assert.equal(verifyFormat(root,2),true)
  const [entry] = peekCatalogV2(root).entries
  const {revision,ref:automatic,slots,undo,preReset} = preview.read({root,row:entry})
  const shown = {revision,automatic,slots,undo,preReset}
  assert.deepEqual(automatic,index.automatic.ref)
  const options = {root,systems,run,present}
  const page = await candidateRecovery({...options,entry,inspect:assert.fail})
  try { assert.deepEqual(page.model.items.map(item => item.id),['cancel','inspect','copy']) }
  finally { await page.close() }
  const command = {action:'load',number:1}
  assert.equal((await candidatePosition({entry,shown,command},{...options,inspect:assert.fail})).kind,'library')
  command.confirmed = 'load'
  const blocked = await candidatePosition({entry,shown,command},{...options,inspect:async () => ({status:'missing'})})
  assert.equal(blocked.kind,'library')
  await assert.rejects(candidatePosition({entry,shown:{...shown,revision:revision-1},command},options),{code:'ESTALE'})
  assert.deepEqual(inventoryTree(root),before)

  const result = await candidatePosition({entry,shown,command},options)
  assert.equal(result.kind,'play')
  assert.deepEqual(result.ref,index.slots[0].ref)
  assert.equal(verifyFormat(root,3),true)
  const folder = join('games',gameKey(game))
  const {current} = inspectIndexesV2(join(root,folder),game)
  assert.deepEqual(current.automatic.ref,result.ref)
  assert.deepEqual(current.undo,automatic)
  assert.deepEqual(current.slots,index.slots)
  assert.deepEqual(current.preReset,index.preReset)
  const [seal] = offlineSeals(root,JSON.parse(readFileSync(join(root,'format.json'))))
  assert.deepEqual(inspectIndexesV2(join(root,'rollback',seal,folder),game).current,index)
  assert.deepEqual(inventoryTree(dir),original)
}

async function directPhase0({dir, copy, path, game, index:original, expected, buildId}) {
  assert.equal(buildId, phase0Id)
  const before = inventoryTree(dir)
  await checkPhase0({dir:copy, path, game}, async ({lock, index, resume, rom, view}) => {
    assert.deepEqual(index, original)
    for (const target of ['automatic','preReset','undo',1,2,3,4]) {
      const point = expected.find(item => item.target === target)
      let data = resume
      if (target !== 'automatic') {
        const shown = view()
        const action = target === 'preReset' ? 'restore' : target === 'undo' ? 'undo' : 'load'
        const command = {action, confirmed:action, number:action === 'load' ? target : undefined}
        const {result} = await changeFromLibraryV2(lock, positions, {systems, rom, run, present,
          shown:{...shown, automatic:shown.ref}, command})
        assert.equal(result.outcome, 'completed')
        const {current} = ownedIndexesV2(lock)
        assert.deepEqual(current.slots, original.slots)
        if (action === 'restore') assert.deepEqual(current.undo, original.undo)
        data = positions.read(lock.dir, current)
      }
      assert.equal(data.manifest.frameNumber, point.frameNumber)
      const saved = generationSnapshot(data, data.ref)
      for (const part of ['frame','battery','clock']) assert.equal(saved.hashes[part], point[part])
      replay(data, {saved}, rom, candidateBuild, openCandidateAdapter)
    }
  })
  assert.deepEqual(inventoryTree(dir), before)
}

// A third identity belongs only to this reader. Keep the real ABI 4 table closed.
async function syntheticDestination(lock, index, rom) {
  const build = {...candidateBuild, options:checksum('test destination')}
  const id = fingerprintId(build)
  const routes = [fingerprintId(expectedBuild), phase0Id, id].map(fingerprint => ({fingerprint, loader:'gba-v11'}))
  const synthetic = positionReader(build, (system, dest) => system === 'gba' && dest === id ? routes : [])
  assert.deepEqual(compatibleSources('gba', id), [])
  assert.equal(synthetic.read(lock.dir, index, 'undo').source, fingerprintId(expectedBuild))
  const source = synthetic.read(lock.dir, index)
  assert.equal(source.source, phase0Id)
  assert.equal(source.destination, id)
  const snapshot = generationSnapshot(source, source.ref)
  for (const [part, offset] of [['state',0], ['clock',3]]) {
    const damaged = structuredClone(snapshot)
    damaged.payloads[part][offset] ^= 1
    damaged.hashes[part] = checksum(damaged.payloads[part])
    const player = openCandidateAdapter(boundaryIdentity(index.game, candidateBuild), rom)
    try { assert.throws(() => player.restore(damaged), /memory disagree|clock format/) }
    finally { player.close() }
  }
  const writer = saveWriterV2(lock, {positions:synthetic})
  const result = await writer.submit({...writer.status(), sequence:1, kind:'detach',
    snapshot:timedCapture({...snapshot, build}, source.manifest)})
  assert.equal(result.outcome, 'committed')
  const {current} = ownedIndexesV2(lock)
  assert.deepEqual(current.fallback, index.automatic)
  assert.equal(synthetic.read(lock.dir, current).manifest.parent, source.ref.id)
  assert.equal(current.automatic.fingerprint, id)
  assert.equal(inspectRecoveryV2(lock, positions).reason, 'incompatible')
  await assert.rejects(upgradeAutomatic(lock, {systems, rom, run:assert.fail, present:assert.fail}),
    {code:'EINCOMPATIBLE'})
  assert.deepEqual(ownedIndexesV2(lock).current, current)
}

const retiredSystems = createRegistry([...systems.descriptors,...[gb,gbc].map(profile =>
  ({profile,status:'retired',builds:[gbBuild]}))])
const press = (page,name) => page.handle({type:'ui',key:{name}})

test('older games resume at Home and export from Settings without a retired core', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const source = await openWriter(f.dir)
  const root = source.dir
  const rom = handheld({model:'dual',sound:'silent'})
  const games = [gb.identify(rom),gbc.identify(rom)]
  const active = {system:'gba',digest:'a'.repeat(64)}
  const original = join(f.root,'absent.gb')
  const managed = join(root,'roms',gameKey(games[1])+'.gbc')
  const inherited = {bindings:{mute:'k'},systems:{gb:{bindings:{a:'m'}},gbc:{bindings:{a:'j'}}}}
  try {
    const {sessions} = source.claim({games:[active,...games]})
    fs.mkdirSync(join(root,'roms','gbc'),{mode:0o700})
    fs.writeFileSync(managed,rom,{mode:0o600})
    const entries = [libraryEntryV2(active,join(f.root,'active.gba'),1,
      {ordinal:1,activity:{order:1,playedAt:1}})]
    const views = {}
    for (const [i,game] of games.entries()) {
      const key = gameKey(game)
      const path = i ? managed : original
      const activity = {order:i+2,playedAt:i+2}
      entries.push(libraryEntryV2(game,path,1,{ordinal:i+2,activity,hidden:!i,
        managedCopy:i ? hashPrivateFile(path,rom.length) : null}))
      views[game.system] = {sort:'alphabetical',selectedKey:key,scroll:0}
      const state = Buffer.alloc(0x11800)
      state.writeUInt32LE(0x00400003)
      state.writeUInt32LE(crc32(rom),4)
      state[8] = i ? 0x80 : 0
      const initial = {...capture(i+1),game,build:gbBuild,width:160,height:144,clock:'none',cartridge:'none',
        payloads:{state,frame:Buffer.alloc(160*144*4,255)}}
      const lock = sessions.get(key)
      recordOpenV2(lock,{key,order:activity.order,visibility:1},{path,playedAt:activity.playedAt,initial},
        {destination:fingerprintId(gbBuild),check:(_, {manifest,payloads}) => validatePosition(manifest,payloads)})
      storePreferencesV2(preferenceFiles(lock.dir,'settings'),{volume:40+i})
    }
    await editCatalogV2(source,data => {
      Object.assign(data,{entries,views,nextOrder:4,lastPlayableSystem:'gbc',target:{key:gameKey(games[1]),order:3}})
    })
    storePreferencesV2(preferenceFiles(root,'config'),{...inherited,volume:35})
    fs.writeFileSync(join(root,'config.json'),JSON.stringify({version:2,overrides:{...inherited,volume:40,
      systems:{...inherited.systems,gba:{volume:50}}}}))
  } finally { source.close() }
  const upgraded = await openWriter(root,{version:3})
  upgraded.close()
  storePreferencesV2(preferenceFiles(root,'config'),{volume:65})
  const before = inventoryTree(root)
  const probes = []
  const pages = launchPagesV2({systems:retiredSystems,settingsMenu:candidateSettings,
    inspectCore:({system}) => { probes.push(system); return {status:'missing'} }})
  const nav = navigation({root,pages,context:() => ({pane:{protocol:'blocks'}}),open:assert.fail})
  t.after(() => nav.dispose())
  const notice = await pages.openMenu({kind:'auto'},{root})
  assert.equal(notice.screen,'home')
  assert.match(notice.model.warning,/Settings → Back up older games.*v0.1.0/)
  assert.deepEqual(probes,[])
  const home = await nav.route(press(notice,'return'),notice)
  assert.equal(home.model.warning,undefined)
  for (const request of [{kind:'auto'},{kind:'resume'},{kind:'resume',id:'gb:'+games[0].digest}]) {
    const again = await pages.openMenu(request,{root})
    assert.equal(again.screen,'home')
    assert.equal(again.model.warning,notice.model.warning)
  }
  assert.ok(probes.every(id => id === 'gba'))
  press(home,'down')
  const settings = await nav.route(press(home,'return'),home)
  press(settings,'end')
  assert.equal(settings.model.items[settings.model.selected].label,'Back up older games')
  const field = await nav.route(press(settings,'return'),settings)
  const dest = join(fs.realpathSync(f.root),'older')
  await field.handle({type:'paste',text:dest})
  const confirm = await press(field,'return')
  press(confirm,'down')
  const result = await press(confirm,'return')
  assert.match(result.model.warning,/Unverified copy.*Missing linked original.*absent.gb/)
  assert.equal(verifyFormat(dest),true)
  const copy = peekCatalogV2(dest,{registry:retiredSystems})
  assert.deepEqual(copy.entries.map(row => row.game),games)
  assert.equal(copy.entries[0].hidden,true)
  assert.equal(copy.entries[0].path,original)
  assert.equal(copy.target.key,gameKey(games[1]))
  assert.equal(verifyManagedOwnership(dest,copy.entries[1],{registry:releasedProfiles}).verified,true)
  assert.equal(copy.entries[1].path,join(dest,'roms',gameKey(games[1])+'.gbc'))
  assert.deepEqual(fs.readdirSync(join(dest,'games/gba')),[])
  assert.deepEqual(fs.readdirSync(join(dest,'roms/gba')),[])
  for (const [file,volume] of [['config.json',40],['config.last-good.json',35]])
    assert.deepEqual(decodePreferenceRecord(readFileSync(join(dest,file)),volume === 35).overrides,
      {...inherited,volume})
  assert.deepEqual(inventoryTree(root),before)

  fs.unlinkSync(managed)
  const absent = inventoryTree(root)
  const saves = join(f.root,'saves')
  assert.throws(() => copyHome(root,saves),/Cannot verify/)
  const saved = copyOlderGames(root,saves)
  assert.equal(saved.verified,false)
  assert.equal(peekCatalogV2(saved.destination).entries[1].managedCopy,null)
  for (const game of games) {
    const dir = join('games',gameKey(game))
    const from = inspectIndexesV2(join(root,dir),game).current
    for (const folder of [dest,saved.destination]) {
      const copy = inspectIndexesV2(join(folder,dir),game).current
      assert.deepEqual(copy.automatic,from.automatic)
      assert.deepEqual(readFileSync(join(folder,dir,'settings.json')),readFileSync(join(root,dir,'settings.json')))
      const lock = lockGame(game,folder,undefined,true)
      try { assert.equal(readGeneration(lock,copy.automatic.ref).manifest.frameNumber,games.indexOf(game)+1) }
      finally { lock.close() }
    }
  }
  assert.deepEqual(inventoryTree(root),absent)
  // Restore the linked original so only the game preferences affect verification.
  fs.writeFileSync(original,rom,{mode:0o600})
  const dir = join('games',gameKey(games[0]))
  const prefs = join(dest,dir)
  const files = ['settings.json','settings.last-good.json']
  const pair = files.map(name => readFileSync(join(prefs,name)))
  assert.equal(copyOlderGames(dest,join(f.root,'complete')).verified,true)
  for (const [i,name] of files.entries()) {
    fs.unlinkSync(join(prefs,name))
    const partial = copyOlderGames(dest,join(f.root,'partial-'+i))
    assert.equal(partial.verified,false)
    const folder = join(partial.destination,dir)
    assert.deepEqual(readFileSync(join(folder,files[1-i])),pair[1-i])
    assert.deepEqual(inspectIndexesV2(folder,games[0]).current.automatic,
      inspectIndexesV2(prefs,games[0]).current.automatic)
    fs.writeFileSync(join(prefs,name),pair[i],{mode:0o600})
  }
  fs.writeFileSync(join(prefs,files[0]),'broken')
  assert.equal(copyOlderGames(dest,join(f.root,'malformed')).verified,false)
  storePreferencesV2(preferenceFiles(prefs,'settings'),{volume:200})
  assert.equal(copyOlderGames(dest,join(f.root,'invalid')).verified,false)

  const paused = navigation({root,pages,context:() => ({play:{}})})
  const blocked = await paused.route({kind:'older-games'})
  assert.match(blocked.model.warning,/return Home/)
})

test('older games discovery uses settings and unlisted stores independently of launch', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const legacy = navigation({root:f.dir,context:() => ({inspect:() => ({status:'missing'})})})
  const home = await legacy.route({screen:'home',error:true})
  assert.equal(home.screen,'home')
  assert.equal(typeof home.handle,'function')
  const writer = await openWriter(f.dir,{version:3})
  const root = writer.dir
  writer.close()
  const pages = launchPagesV2({systems:retiredSystems,settingsMenu:options => options,inspectCore:assert.fail})
  const settings = () => pages.settingsMenu({root})
  assert.equal((await settings()).olderGames,false)
  storePreferencesV2(preferenceFiles(root,'config'),{systems:{gb:{volume:42}}})
  assert.equal((await pages.resolve({kind:'auto'},{root})).retirement,true)
  assert.equal((await settings()).olderGames,true)
  assert.equal(copyOlderGames(root,join(f.root,'good')).verified,true)
  storePreferencesV2(preferenceFiles(root,'config'),{systems:{gb:{volume:200}}})
  assert.equal(copyOlderGames(root,join(f.root,'bad')).verified,false)
  const user = {bindings:{mute:'a'},systems:{gba:{bindings:{l:'q'}},gb:{bindings:{a:'j'}}}}
  assert.deepEqual(resolveSettingsV2({user}).inactiveErrors,[])
  storePreferencesV2(preferenceFiles(root,'config'),user)
  const conflict = copyOlderGames(root,join(f.root,'conflict'))
  assert.equal(conflict.verified,false)
  const {overrides} = decodePreferenceRecord(readFileSync(join(conflict.destination,'config.json')))
  assert.equal(overrides.systems.gba,undefined)
  for (const id of ['gb','gbc']) {
    const after = resolveSettingsV2({user:overrides},{},id)
    assert.deepEqual(after.actual.bindings,resolveSettingsV2({user},{},id).actual.bindings)
    assert.deepEqual(after.inactiveErrors.map(error => error.system),['gba'])
  }
  storePreferencesV2(preferenceFiles(root,'config'),{volume:25})
  const game = {system:'gbc',digest:'b'.repeat(64)}
  const owner = await openWriter(root,{version:3})
  try { owner.claim({games:[game]}) } finally { owner.close() }
  assert.equal((await settings()).olderGames,true)
  const saved = copyOlderGames(root,join(f.root,'unlisted'))
  assert.equal(saved.verified,false)
  assert.ok(fs.existsSync(join(saved.destination,'games',gameKey(game),'session.lock')))
})

test('older-games export validates menuSize and strips only menuSize from exported config pairs', async t => {
  const f = storageFixture(t)
  fs.chmodSync(f.dir, 0o700)
  const writer = await openWriter(f.dir, {version:3})
  const root = writer.dir
  writer.close()

  // Valid menuSize is stripped from both config.json and config.last-good.json while keeping all other preferences.
  const validUser = {volume:40, menuAudio:false, theme:'pocket', menuSize:'large', systems:{gb:{volume:42}}}
  storePreferencesV2(preferenceFiles(root, 'config'), validUser)
  const exported = copyOlderGames(root, join(f.root, 'older-valid'))
  assert.equal(exported.verified, true)
  const expected = {volume:40, menuAudio:false, theme:'pocket', systems:{gb:{volume:42}}}
  for (const [file, backup] of [['config.json', false], ['config.last-good.json', true]]) {
    const {overrides} = decodePreferenceRecord(readFileSync(join(exported.destination, file)), backup)
    assert.deepEqual(overrides, expected)
    assert.equal(Object.hasOwn(overrides, 'menuSize'), false)
  }

  // Invalid menuSize still fails verification on export.
  storePreferencesV2(preferenceFiles(root, 'config'), {...validUser, menuSize:'huge'})
  const invalid = copyOlderGames(root, join(f.root, 'older-invalid'))
  assert.equal(invalid.verified, false)
  for (const [file, backup] of [['config.json', false], ['config.last-good.json', true]]) {
    const {overrides} = decodePreferenceRecord(readFileSync(join(invalid.destination, file)), backup)
    assert.equal(Object.hasOwn(overrides, 'menuSize'), false)
  }
})
