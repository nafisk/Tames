// WIN34 timing only. Use the WIN32B pins and a fresh private sibling per run.
// Only the sibling's controller entry changes. No terminal or device output.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {readFileSync,writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {checksum} from '../../src/contracts/records.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {nesRom} from './cartridges.mjs'
import {memoryPaint} from './presentation.mjs'
import {withPlayerStage} from './windows-player.mjs'

const games = {gba:testRom(),nes:nesRom({chrRam:true})}

// Compare both clocks with completed steps. The cold boot's steps precede
// the metrics counter, so use differences throughout.
function interval(start,end,speed,minimumMs,fps,memoryReceipts) {
  const elapsedMs = end.at-start.at
  const runnerMs = end.status.time-start.status.time
  const activeMs = end.game.activeMs-start.game.activeMs
  const fastMs = end.game.fastMs-start.game.fastMs
  const gameMs = end.status.gameMs-start.status.gameMs
  const steps = end.game.steps-start.game.steps
  const expected = elapsedMs*speed*fps/1000
  const errorPercent = 100*(steps/expected-1)
  const report = {speed,elapsedMs,runnerMs,activeMs,fastMs,gameMs,steps,expected,errorPercent,memoryReceipts,
    firstFrame:start.status.frameNumber,lastFrame:end.status.frameNumber}
  const detail = JSON.stringify(report)
  assert.ok(elapsedMs >= minimumMs && activeMs >= minimumMs,detail)
  assert.ok(Math.abs(runnerMs-activeMs) < .01 && Math.abs(activeMs/elapsedMs-1) <= .01,detail)
  assert.ok(Math.abs(fastMs-(speed === 4 ? activeMs : 0)) < .01,detail)
  assert.ok(Math.abs(gameMs-activeMs*speed) < .01,detail)
  assert.equal(steps,end.status.frameNumber-start.status.frameNumber,detail)
  assert.ok(Math.abs(errorPercent) <= 1 && Math.abs(steps/(activeMs*speed*fps/1000)-1) <= .01,detail)
  assert.ok(memoryReceipts > 0 && memoryReceipts < steps,detail)
  return report
}

async function qualify(system,digest) {
  await windowsController()
  assert.deepEqual(registry.ids,['gba','nes'])
  assert.ok(windowsAudio && windowsView.gamepad)
  const {defaultBuild,defaultBuildId} = registry.resolve(system)
  const {pages,openRunner} = await playerServices()
  const folder = join(import.meta.dirname,'inputs')
  const root = join(folder,'store-'+system)
  const pane = {epoch:1,state:{columns:80,rows:24}}
  const view = {paneRevision:1,request(type,data) {
    assert.equal(type,'frame')
    return memoryPaint(data)
  }}
  const path = join(folder,'Generated.'+system)
  function checkedRunner(options) {
    assert.equal(options.audioSink,'silent')
    assert.equal(options.scripted,false)
    assert.equal(checksum(options.rom),digest)
    return openRunner(options)
  }
  const result = await openVerified({kind:'open',path},{root,resolve:pages.resolve,openRunner:checkedRunner,view,pane,
    scripted:false,measure:true,audioSink:'silent'})
  assert.equal(result.screen,'game',result.message)
  const {first,runner,delivery} = result
  try {
    const {game,info} = runner.ready
    assert.deepEqual(game,{system,digest})
    assert.equal(runner.ready.resumed,false)
    assert.equal(first.activity.status,'target')
    assert.equal(first.audio.running,false)
    assert.equal(first.audio.metrics,null)
    verifyReportedTiming(info,defaultBuild,system)
    const {fps} = reference(system)
    // testRom moves one mint stripe row per VBlank after two boot steps.
    // NROM exposes a 16-bit NMI count in the uncropped picture.
    const observe = system === 'nes' ? nesProgress() : ({status,result}) => {
      assert.equal(result.pixels.indexOf(0xff4afbbd),240*((status.frameNumber-2)%144))
    }
    async function sample(speed) {
      const before = performance.now()
      const {status,result,audio} = await runner.request('metrics')
      const at = (before+performance.now())/2
      assert.equal(status.speed,speed)
      assert.equal(status.paused,false)
      assert.equal(status.sleeps,0)
      assert.equal(status.activeMs,Math.round(result.game.activeMs))
      assert.equal(audio.running,false)
      assert.equal(result.saves.failed,0)
      return {at,status,game:result.game}
    }
    const windows = []
    for (const [speed,minimumMs] of [[1,60000],[4,5000],[1,5000]]) {
      if (windows.length) {
        const edge = await runner.request('key',{action:'fastForward',source:'kitty',down:speed === 4})
        assert.equal(edge.result,'posted')
      }
      await delay(250)
      const start = await sample(speed)
      let memoryReceipts = 0
      while (performance.now()-start.at < minimumMs+100) {
        if ((await delivery.pull(runner,{pane,observe})).submitted) memoryReceipts++
        await delay(33)
      }
      windows.push(interval(start,await sample(speed),speed,minimumMs,fps,memoryReceipts))
    }
    const pause = await runner.request('key',{action:'menu',down:true})
    assert.equal(pause.result,'menu')
    const picture = await runner.request('picture',{geometry:pane.epoch})
    assert.equal(picture.status.paused,true)
    observe(picture)
    const exit = await runner.close()
    assert.equal(exit.code,0)
    assert.equal(runner.receipt.outcome,'committed')
    assert.equal(sessionBusy(game,root),false)
    const {saves} = runner.measurements
    assert.ok(saves.failed === 0 && saves.peakPending <= 1 && saves.committed.count > 1)
    const dir = join(root,'games',system,digest)
    const {current} = inspectIndexesV2(dir,game)
    const {manifest,payloads} = positionReader(defaultBuild,undefined,registry.saveProfile).read(dir,current)
    assert.equal(current.revision,runner.receipt.revision)
    assert.equal(manifest.frameNumber,picture.status.frameNumber)
    assert.equal(manifest.activeMs,picture.status.activeMs)
    assert.equal(checksum(payloads.frame),checksum(picture.result.pixels))
    if (system === 'gba') assert.equal(payloads.battery[0],(manifest.frameNumber-2)%144)
    console.log(JSON.stringify({system,digest,build:defaultBuildId,referenceFps:fps,reportedFps:info.fps,
      audio:'silent',windows,saves,savedFrame:manifest.frameNumber,revision:current.revision,exit:exit.code}))
  } finally {
    delivery.close()
    await runner.disconnect()
  }
}

export function timingSources(read,knownLocal) {
  // Keep the timing check's hardware references and marker decoder together
  // without importing its terminal stack into the outer staging process.
  const timing = readFileSync(new URL('../../tools/checks/timing.mjs',import.meta.url),'utf8')
  const helpers = timing.match(/^const pad=[\s\S]*?^export function verifyReportedTiming\([\s\S]*?^\}/m)?.[0]
  assert.ok(helpers)
  const digests = Object.fromEntries(Object.entries(games).map(([id,rom]) => [id,checksum(rom)]))
  return {'terminal.mjs':`
    import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {setTimeout as delay} from 'node:timers/promises'
    import {playerServices,windowsController} from './src/app/app.mjs'
    import {openVerified} from './src/app/controller.mjs'
    import {checksum} from './src/contracts/records.mjs'
    import {sessionBusy} from './src/data/lock.mjs'
    import {inspectIndexesV2} from './src/data/storage/index.mjs'
    import {positionReader} from './src/data/storage/read.mjs'
    import {candidateBuild,gbBuild} from './src/systems/mgba/compat.mjs'
    import {registry,nesTrial,windowsAudio,windowsView} from './src/systems/registry.mjs'
    ${helpers}
    ${memoryPaint}
    ${interval}
    ${qualify}
    assert.equal(process.env.LOCALAPPDATA,${JSON.stringify(knownLocal)})
    assert.equal(process.cwd(),import.meta.dirname)
    const digests = ${JSON.stringify(digests)}
    const system = process.argv[2]
    assert.ok(Object.hasOwn(digests,system))
    await qualify(system,digests[system])
  `}
}

if (import.meta.main) {
  const systems = process.argv.slice(2)
  assert.ok(systems.length && systems.every(id => Object.hasOwn(games,id)) && new Set(systems).size === systems.length)
  withPlayerStage(timingSources,({cwd,exe,env}) => {
    for (const system of systems) {
      writeFileSync(join(cwd,'Generated.'+system),games[system],{flag:'wx'})
      const report = JSON.parse(execFileSync(exe,[system],{cwd,env,encoding:'utf8',timeout:120000}))
      assert.equal(report.system,system)
      assert.equal(report.digest,checksum(games[system]))
      console.log(JSON.stringify(report))
    }
  })
}
