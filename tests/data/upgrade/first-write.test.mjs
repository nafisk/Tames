import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {Worker} from 'node:worker_threads'
import {parseCandidateCommand} from '../../../src/app/cli.mjs'
import {openPlayerRunner} from '../../../src/app/controller.mjs'
import {inspectCommand} from '../../../src/app/inspection.mjs'
import {launchResolved, resolveLaunchV2} from '../../../src/app/launch.mjs'
import {candidateLibrary} from '../../../src/app/library.mjs'
import {previewImports, withCatalogWriter} from '../../../src/app/reconcile.mjs'
import {boundaryIdentity} from '../../../src/contracts/records.mjs'
import {timedCapture} from '../../../src/contracts/snapshot.mjs'
import {previewServiceV2, verifiedProgress} from '../../../src/data/preview.mjs'
import {removeGameV2} from '../../../src/data/library/activity.mjs'
import {gameKey, libraryEntry, peekCatalogV2, previewCatalogV2, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {encodeCatalogV2} from '../../../src/data/library/catalog-records.mjs'
import {saveConsoleView} from '../../../src/data/library/query.mjs'
import {inspectSelection} from '../../../src/data/library/selection.mjs'
import {lockGame, lockUpgrade} from '../../../src/data/lock.mjs'
import {openSettings} from '../../../src/data/settings.mjs'
import {openSettingsV2} from '../../../src/data/settings-writer.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {pruneGenerationsV2} from '../../../src/data/storage/retention.mjs'
import {emptyIndexV2, indexV2Codec} from '../../../src/data/storage/schema.mjs'
import {openCurrentWriter as openWriter, openWriter as priorWriter, verifyFormat} from '../../../src/data/upgrade/replay.mjs'
import {testRom} from '../../../src/diagnostics/test-rom.mjs'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {trialOwner} from '../../../src/runtime/trial.mjs'
import {readGba} from '../../../src/systems/identity.mjs'
import {openAdapter} from '../../fixtures/mgba.mjs'
import {candidateBuild, expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {registry} from '../../../src/systems/registry.mjs'
import {candidateTrial} from '../../fixtures/candidate-trial.mjs'
import {memoryPaint} from '../../fixtures/presentation.mjs'
import {game, savedMoment} from '../../fixtures/records.mjs'
import {snapshot, storageFixture} from '../../fixtures/storage.mjs'
import {createV1} from '../../fixtures/v1.mjs'

function home(t) {
  const f = storageFixture(t)
  fs.chmodSync(f.dir,0o700)
  const root = fs.realpathSync(f.dir)
  const path = join(f.root,'New game.gba')
  fs.writeFileSync(path,testRom(),{mode:0o600})
  return {root,path}
}

async function priorHome(t) {
  const f = home(t)
  openSettings({root:f.root}).edit('user','volume',37)
  await updateCatalog(f.root,data => {
    data.entries.push(libraryEntry(game,join(f.root,'Old.gba'),1))
  })
  return f
}

async function audio(root) {
  const page = openSettingsV2({root,prepare:openWriter,system:'gba'})
  try {
    return await page.command({op:'edit',scope:'user',field:'menuAudio',value:false})
  } finally { await page.close() }
}

const actions = {
  settings: async ({root},busy) => {
    const report = await audio(root)
    assert.equal(report.temporaryOnly,busy)
    if (!busy) {
      assert.equal(report.actual.menuAudio,false)
      assert.equal(report.actual.volume,37)
    }
  },
  sort: ({root}) => withCatalogWriter(root,lease => saveConsoleView(lease,'gba',
    {sort:'alphabetical',selectedKey:null,scroll:0})),
  repair: ({root}) => withCatalogWriter(root),
  import: async ({root,path},busy) => {
    const token = await inspectSelection(path)
    const result = await previewImports(root,[{label:'New game.gba',token}]).confirm()
    assert.equal(result.status,busy ? 'failed' : 'added')
  },
  removal: async ({root}) => {
    const [selected] = previewCatalogV2(root).entries
    const result = await withCatalogWriter(root,lease => removeGameV2(lease,selected,{confirmed:true}))
    assert.equal(result.removed,true)
  },
  cleanup: ({root}) => withCatalogWriter(root,lease => {
    const lock = lease.claim({games:[game]}).sessions.get(gameKey(game))
    assert.equal(pruneGenerationsV2(lock).removed,1)
  })
}

for (const [name,act] of Object.entries(actions)) {
  test(name+' as first edit waits for exclusive preparation and keeps the v1 evidence', async t => {
    const f = await priorHome(t)
    const {root} = f
    if (name === 'cleanup') {
      const old = lockGame(game,root)
      try {
        const base = initializeIndex(old)
        const ref = stageGeneration(old,savedMoment(expectedBuild,1))
        publishIndex(old,base,checkpointIndex(base,expectedBuild,ref))
        stageGeneration(old,savedMoment(expectedBuild,2))
      } finally { old.close() }
    }
    const barrier = lockUpgrade(root,true)
    const files = ['library.json','library.backup.json','config.json','config.last-good.json']
    const originals = files.map(name => fs.readFileSync(join(root,name)))
    try {
      const before = snapshot(root)
      if (['settings','import'].includes(name)) await act(f,true)
      else await assert.rejects(act(f,true),{code:'EBUSY'})
      assert.deepEqual(snapshot(root),before)
    } finally { barrier.close() }
    await act(f,false)
    assert.equal(verifyFormat(root,3),true)
    const catalog = peekCatalogV2(root)
    assert.equal(catalog.entries.length,name === 'import' ? 2 : 1)
    assert.equal(catalog.entries[0].hidden,name === 'removal')
    if (name === 'sort') assert.equal(catalog.views.gba.sort,'alphabetical')
    if (name === 'cleanup') {
      const generations = join('games/gba',game.digest,'generations')
      assert.equal(fs.readdirSync(join(root,generations)).length,1)
      assert.equal(fs.readdirSync(join(root,'rollback/v1',generations)).length,2)
    }
    for (const [i,file] of files.entries())
      assert.deepEqual(fs.readFileSync(join(root,'rollback/v1',file)),originals[i])
    const after = snapshot(root)
    await assert.rejects(updateCatalog(root,data => { data.entries = [] }))
    assert.deepEqual(snapshot(root),after)
  })
}

test('a settings-only installation protects both original files without inventing a v1 library', async t => {
  const {root} = home(t)
  openSettings({root}).edit('user','volume',37)
  const files = ['config.json','config.last-good.json']
  const original = files.map(file => fs.readFileSync(join(root,file)))
  assert.equal((await audio(root)).temporaryOnly,false)
  assert.equal(verifyFormat(root,3),true)
  assert.deepEqual(peekCatalogV2(root).entries,[])
  assert.equal(fs.existsSync(join(root,'rollback/v1')),false)
  for (const [i,name] of files.entries())
    assert.deepEqual(fs.readFileSync(join(root,'rollback/config-v1',name)),original[i])
})

test('both candidate names can inspect new and v1 homes without starting conversion', async t => {
  const {root} = await priorHome(t)
  const absent = join(root,'absent')
  for (const dir of [absent,root]) {
    const before = snapshot(root)
    for (const name of ['tames','termgba']) {
      for (const args of [['--help'],['list','--json'],['config','check'],['config','show'],['doctor','--json']]) {
        const request = parseCandidateCommand(args,name,registry)
        if (request.kind === 'help') continue
        const result = await inspectCommand(request,{root:dir,candidate:true})
        assert.equal(result.error,undefined)
        if (request.kind === 'list') assert.equal(JSON.parse(result.out).games.length,dir === root ? 1 : 0)
        assert.deepEqual(snapshot(root),before)
      }
    }
    const menu = await resolveLaunchV2({kind:'library'},{root:dir})
    assert.equal(menu.screen,'library')
    assert.equal(menu.catalog.entries.length,dir === root ? 1 : 0)
    assert.deepEqual(snapshot(root),before)
  }
})

async function priorSave(t) {
  const {root,path} = home(t)
  const {rom,identity:game} = readGba(path)
  await updateCatalog(root,data => { data.entries.push(libraryEntry(game,path,1)) })
  const lock = lockGame(game,root)
  const player = openAdapter(boundaryIdentity(game,expectedBuild),rom)
  try {
    for (let i=0; i<47; i++) player.step(['a'])
    const saved = timedCapture(player.capture(),{frameNumber:47,activeMs:735,capturedAt:1700000000000})
    const base = initializeIndex(lock)
    const ref = stageGeneration(lock,saved)
    const index = checkpointIndex(base,expectedBuild,ref)
    publishIndex(lock,base,index)
    return {root,dir:lock.dir,saved,ref,revision:index.revision}
  } finally { player.close(); lock.close() }
}

test('library Resume previews v1 without writes and launches the exact selected frame', async t => {
  const {root,saved,ref,revision} = await priorSave(t)
  const before = snapshot(root)
  const {catalog} = await resolveLaunchV2({kind:'library'},{root})
  const page = candidateLibrary({root,catalog,system:'gba'})
  t.after(() => page.close())
  await page.ready
  assert.equal(page.model.items[0].action,'Resume')
  assert.deepEqual(Buffer.from(page.model.aside.frame.pixels.buffer),saved.payloads.frame)
  assert.equal(verifiedProgress(root,catalog.entries[0]),false)
  assert.deepEqual(snapshot(root),before)

  const request = await page.handle({type:'ui',key:{name:'return'}})
  assert.equal(request.kind,'play')
  assert.deepEqual(request.ref,ref)
  assert.equal(request.revision,revision)
  const options = {root,inspect:async () => ({status:'ready'})}
  assert.equal((await resolveLaunchV2({...request,revision:revision+1},options)).screen,'library')
  const destination = await resolveLaunchV2(request,options)
  assert.equal(destination.screen,'ready')
  assert.deepEqual(destination.route.expectedPosition,{ref,revision})
  assert.deepEqual(snapshot(root),before)
  let first
  const result = await launchResolved(openPlayerRunner,destination,{
    scripted:true,audioSink:'silent',pane:{epoch:1},view:{request(action,picture) {
      first = picture
      return memoryPaint(picture)
    }}
  })
  if (result.runner) t.after(() => result.runner.disconnect())
  assert.equal(result.screen,'game',result.message)
  assert.equal(first.frameNumber,saved.frameNumber)
  assert.deepEqual(Buffer.from(first.frame.pixels.buffer),saved.payloads.frame)
  assert.equal(verifyFormat(root,3),true)
  assert.equal((await result.runner.close()).code,0)
})

test('v1 Resume rejects upgrade markers, mixed copies and damaged progress without repair', async t => {
  const {root,dir,ref} = await priorSave(t)
  const catalog = previewCatalogV2(root)
  const [row] = catalog.entries
  const preview = previewServiceV2(root)
  const tag = preview.tagFor(row)
  async function rejects(name) {
    const before = snapshot(root)
    const view = await preview.read(row,tag,new AbortController().signal)
    assert.equal(view.action,'Recover',name)
    assert.deepEqual(snapshot(root),before)
  }
  for (const name of ['upgrade.json','.upgrade-next','format.json','.format-next','catalog.pending.json','transition.json']) {
    const path = join(name === 'transition.json' ? dir : root,name)
    fs.writeFileSync(path,'{}',{mode:0o600,flag:'wx'})
    await rejects(name)
    fs.unlinkSync(path)
  }
  const previous = join(dir,'game.previous.json')
  fs.writeFileSync(previous,indexV2Codec.encode(emptyIndexV2(row.game)),{mode:0o600,flag:'wx'})
  await rejects('mixed indexes')
  fs.unlinkSync(previous)
  const frame = join(dir,'generations',ref.id,'frame.bin')
  const bytes = fs.readFileSync(frame)
  fs.writeFileSync(frame,'damaged')
  await rejects('changed frame')
  fs.writeFileSync(frame,bytes)
  for (const name of ['library.json','library.backup.json']) {
    fs.writeFileSync(join(root,name),encodeCatalogV2(catalog))
    await rejects(name)
  }
})

for (const settingsFirst of [false,true]) test('first direct play preserves flat progress, settings first='+settingsFirst, async t => {
  const {dir,path,id,saved} = await createV1(t,3)
  const root = fs.realpathSync(dir)
  const original = ['.json','.srm'].map(ext => [id+ext,fs.readFileSync(join(root,id+ext))])
  if (settingsFirst) assert.equal((await audio(root)).temporaryOnly,false)
  const start = () => checkpointService(null,{
    root,session:'first-play',game:{system:'gba',digest:id},build:candidateBuild,
    route:{direct:true,path},trials:trialOwner(candidateTrial),
    launch:workerData => new Worker(new URL('../../fixtures/slot-launch.mjs',import.meta.url),{workerData})
  })
  const barrier = lockUpgrade(root,true)
  try {
    const before = snapshot(root)
    await assert.rejects(start(),{code:'EBUSY'})
    assert.deepEqual(snapshot(root),before)
  } finally { barrier.close() }
  for (let pass=0; pass<2; pass++) {
    const service = await start()
    try {
      const resume = service.takeResume()
      assert.equal(resume.frameNumber,saved.frames)
      assert.deepEqual(resume.snapshot.build,candidateBuild)
      const prefs = service.preparation.settings.actual
      assert.equal(prefs.volume,70)
      if (settingsFirst) assert.equal(prefs.menuAudio,false)
      for (const file of ['settings.json','settings.last-good.json']) {
        const pair = JSON.parse(fs.readFileSync(join(root,'games/gba',id,file)))
        assert.equal(pair.version,2)
        assert.equal(pair.overrides.volume,70)
      }
      assert.throws(() => lockUpgrade(root,true),{code:'EBUSY'})
      assert.equal(verifyFormat(root,3),true)
      for (const [name,bytes] of original) {
        assert.deepEqual(fs.readFileSync(join(root,name)),bytes)
        assert.deepEqual(fs.readFileSync(join(root,'games/gba',id,'v1',name)),bytes)
      }
    } finally { await service.close({abandon:true}) }
  }
})

test('an earlier writer prepares format 2 and cannot reopen after a current catalog edit', async t => {
  const {root} = home(t)
  ;(await priorWriter(root,{version:2})).close()
  assert.equal(verifyFormat(root),true)
  await actions.sort({root})
  assert.equal(verifyFormat(root,3),true)
  await assert.rejects(priorWriter(root,{version:2}),{code:'ERECOVERY'})
})

test('a late v1 store stays isolated from a live writer and cleanup', async t => {
  const {root} = home(t)
  const writer = await openWriter(root)
  try {
    const old = lockGame(game,root)
    try { initializeIndex(old) } finally { old.close() }
    const before = snapshot(root)
    assert.throws(() => writer.claim({games:[game]}),{code:'ELATEV1'})
    assert.deepEqual(snapshot(root),before)
  } finally { writer.close() }
})
