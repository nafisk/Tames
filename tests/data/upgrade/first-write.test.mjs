import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {Worker} from 'node:worker_threads'
import {parseCandidateCommand} from '../../../src/app/cli.mjs'
import {inspectCommand} from '../../../src/app/inspection.mjs'
import {resolveLaunchV2} from '../../../src/app/launch.mjs'
import {previewImports, withCatalogWriter} from '../../../src/app/reconcile.mjs'
import {removeGameV2} from '../../../src/data/library/activity.mjs'
import {gameKey, libraryEntry, peekCatalogV2, previewCatalogV2, updateCatalog} from '../../../src/data/library/catalog.mjs'
import {saveConsoleView} from '../../../src/data/library/query.mjs'
import {inspectSelection} from '../../../src/data/library/selection.mjs'
import {lockGame, lockUpgrade} from '../../../src/data/lock.mjs'
import {openSettings} from '../../../src/data/settings.mjs'
import {openSettingsV2} from '../../../src/data/settings-writer.mjs'
import {stageGeneration} from '../../../src/data/storage/generation.mjs'
import {checkpointIndex, initializeIndex, publishIndex} from '../../../src/data/storage/index.mjs'
import {pruneGenerationsV2} from '../../../src/data/storage/retention.mjs'
import {openWriter, verifyFormat} from '../../../src/data/upgrade/replay.mjs'
import {testRom} from '../../../src/diagnostics/test-rom.mjs'
import {checkpointService} from '../../../src/runtime/checkpoints.mjs'
import {trialOwner} from '../../../src/runtime/trial.mjs'
import {candidateBuild, expectedBuild} from '../../../src/systems/mgba/compat.mjs'
import {registry} from '../../../src/systems/registry.mjs'
import {candidateTrial} from '../../fixtures/candidate-trial.mjs'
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
    const result = await withCatalogWriter(root,lease => removeGameV2(lease,selected))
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
    assert.equal(verifyFormat(root),true)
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
  assert.equal(verifyFormat(root),true)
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
      assert.equal(verifyFormat(root),true)
      for (const [name,bytes] of original) {
        assert.deepEqual(fs.readFileSync(join(root,name)),bytes)
        assert.deepEqual(fs.readFileSync(join(root,'games/gba',id,'v1',name)),bytes)
      }
    } finally { await service.close({abandon:true}) }
  }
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
