// Run once in a fresh WIN32A sibling. Keep the WIN33 cut, probe and
// lost-receipt assertions together under one resealed QA launcher.
import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {checksum} from '../../src/contracts/records.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {nesRom} from './cartridges.mjs'
import {withPlayerStage} from './windows-player.mjs'
import {qualificationSources} from './windows-save.mjs'

const games = {gba:testRom(),nes:nesRom({chrRam:true})}
// The pristine stage already owns inputs/gba and inputs/nes for source archives.
const gameFolder = system => 'qa-'+system

export function combinedSources(read,knownLocal) {
  const sources = qualificationSources('receipt',read,null)
  const files = 'src/data/files.mjs', probe = 'src/app/probe.mjs'
  sources[files] = qualificationSources('import',read,null)[files]
  sources[probe] = qualificationSources('protect',read,null)[probe]

  function change(file,anchor,value,count = 1) {
    assert.equal(sources[file].split(anchor).length,count+1,'Unexpected WIN33 site '+anchor)
    sources[file] = sources[file].replaceAll(anchor,() => value)
  }
  const controller = 'terminal.mjs'
  change(controller,`await qualify("receipt",null,'${checksum(games.gba)}'`,`
    const [mode,group,selected] = process.argv.slice(2)
    assert.ok(['gba','nes'].includes(selected) && (
      group === 'protect' ? selected === 'nes' && mode === 'substituted' :
      (group === 'import' || group === 'receipt' && selected === 'gba') && ['start','reopen'].includes(mode)))
    assert.equal(process.env.LOCALAPPDATA,${JSON.stringify(knownLocal)})
    assert.equal(process.cwd(),import.meta.dirname)
    assert.equal(process.env.PATH.toLowerCase(),join(process.env.SystemRoot,'System32').toLowerCase())
    await qualify(group,null,selected === 'nes' ? '${checksum(games.nes)}' : '${checksum(games.gba)}'`)
  change(controller,`assert.deepEqual(registry.ids,['gba'])
  assert.equal(windowsAudio,null)
  assert.equal(windowsView.gamepad,undefined)`,`assert.deepEqual(registry.ids,['gba','nes'])
  assert.ok(windowsAudio && windowsView.gamepad)`)
  change(controller,"const folder = join(import.meta.dirname,'inputs')",
    `const folder = join(import.meta.dirname,'inputs',group === 'receipt' ? '' : (${gameFolder})(selected))`)
  change(controller,"'Generated.gba'","'Generated.'+selected")
  change(controller,"'games','gba',digest","'games',selected,digest")
  change(controller,"registry.resolve('gba')","registry.resolve(selected)",2)
  change(controller,"system:'gba'","system:selected",5)
  change(controller,"const pending = join(root,'catalog.pending.json')",`
    if (selected === 'nes' && mode === 'start') {
      const {importProblem} = await import('./src/data/library/selection.mjs')
      const bad = join(folder,'Mapper4.nes')
      await assert.rejects(inspectSelection(bad,{system:selected}),{code:'EIO'})
      assert.match(await importProblem(bad,'EIO',{system:selected}),/mapper 4.*mapper 0[.]$/)
      assert.equal(fs.existsSync(root),false)
    }
    const pending = join(root,'catalog.pending.json')`)

  change(controller,'resolve:pages.resolve,openRunner,view,',"resolve:pages.resolve,openRunner,view,audioSink:'offline',")
  const activity = "assert.equal(first.activity.status,'target')"
  change(controller,activity,`assert.ok(first.audio.metrics && !first.audio.failed)
    ${activity}`)
  const child = 'src/runtime/child.mjs'
  sources[child] = read(child)
  change(child,'const output = stereoOutput(',`if (data.audioSink !== 'offline') throw Error('Expected offline audio.')
  const output = stereoOutput(`)

  // The real loader has already matched the inherited handles and digests.
  // Only the worker replacing the lost one should inherit an audio pin.
  const start = 'await runStorageWorkerV2(parentPort,'
  change('src/data/player-worker.mjs',start,`
    import assert from 'node:assert/strict'
    import {getEnvironmentData} from 'node:worker_threads'
    const {checkedAudio} = await import('../systems/windows.mjs')
    assert.throws(checkedAudio,{message:'Windows native check failed at audio role.'})
    const {audio} = getEnvironmentData('tames.storage')
    if (workerData.standby) {
      assert.ok(typeof audio === 'bigint' && audio > 0n)
      fs.writeFileSync(join(import.meta.dirname,'../../inputs/replacement'),'pinned',{flag:'wx'})
    } else assert.equal(audio,undefined)
    ${start}`)
  return sources
}

function run({stage,cwd,exe,env}) {
  const put = (name,bytes) => fs.writeFileSync(join(cwd,name),bytes,{flag:'wx'})
  const work = join(cwd,'work'), search = join(cwd,'search')
  for (const dir of [work,search,...Object.keys(games).map(system => join(cwd,gameFolder(system)))]) {
    fs.mkdirSync(dir)
    for (const name of ['bridge.dll','shlwapi.dll','libretro-host.dll','fceumm.dll','audio.dll'])
      fs.writeFileSync(join(dir,name),'WIN32 decoy',{flag:'wx'})
  }
  put('medium.txt','intact')
  fs.closeSync(fs.openSync(join(cwd,'medium.txt'),'r+'))
  put(join(gameFolder('nes'),'Mapper4.nes'),nesRom({mmc3:true}))
  function launch(system,group,mode,expected = 0) {
    const result = spawnSync(exe,[mode,group,system],{cwd:work,env:{...env,PATH:search+';'+env.PATH},
      encoding:'utf8',timeout:45000})
    assert.ifError(result.error)
    assert.equal(result.signal,null)
    assert.equal(result.status,expected,result.stderr)
    const evidence = expected === 73 ? {group,exit:73} : JSON.parse(result.stdout)
    assert.equal(evidence.group,group)
    console.log(JSON.stringify({system,mode,...evidence}))
  }
  for (const [system,rom] of Object.entries(games)) {
    put(join(gameFolder(system),'Generated.'+system),rom)
    launch(system,'import','start',73)
    launch(system,'import','reopen')
  }
  put('Generated.gba',games.gba)
  launch('gba','receipt','start')
  assert.equal(fs.readFileSync(join(cwd,'replacement'),'utf8'),'pinned')
  launch('gba','receipt','reopen')
  const core = join(stage,'images/fceumm.dll')
  fs.renameSync(core,join(cwd,'original.dll'))
  fs.copyFileSync(join(stage,'images/images.dll'),core,fs.constants.COPYFILE_EXCL)
  launch('nes','protect','substituted')
  assert.equal(fs.readFileSync(join(cwd,'medium.txt'),'utf8'),'intact')
  console.log(JSON.stringify({mapper4:'refused',audio:'offline',replacement:'pinned',storageAudio:'refused'}))
}

if (import.meta.main) withPlayerStage(combinedSources,run)
