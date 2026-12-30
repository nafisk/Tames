// Live WASAPI checks for a disposable, resealed copy of the combined player.
// Run menu and game separately so a missing output can be retried in isolation.
import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {join} from 'node:path'
import {audioRom} from '../../tools/checks/audio-fixture.mjs'
import {memoryPaint} from './presentation.mjs'
import {withPlayerStage} from './windows-player.mjs'

async function menuCheck() {
  const events = []
  const stream = warmMenuAudio({trace:event => events.push(event)})
  try {
    assert.ok(await stream.ready,'No default menu output')
    assert.ok(stream.play('move',20))
    await delay(250)
    stream.finish()
  } finally { await stream.close() }
  assert.equal(events.length,1)
  const {outcome,first,last} = events[0]
  assert.equal(outcome,'played')
  assert.ok(Number.isFinite(last-first) && last>first)
  return {cue:'move',durationMs:last-first}
}

async function gameCheck() {
  const {pages,openRunner} = await playerServices()
  const root = join(import.meta.dirname,'inputs','output-store')
  const path = join(import.meta.dirname,'inputs','Tone.gba')
  const view = {paneRevision:1,request(type,data) {
    assert.equal(type,'frame')
    return memoryPaint(data)
  }}
  const opened = await openVerified({kind:'open',path,paused:true},{root,resolve:pages.resolve,
    openRunner,view,pane:{epoch:1,state:{columns:80,rows:24}}})
  assert.equal(opened.screen,'game',opened.message)
  const {runner,first} = opened
  const {request} = runner
  const edit = (scope,field,value) => request('settings',{op:'edit',scope,field,value})
  const key = (action,down) => request('key',{action,down,source:'kitty'})
  async function playing(since) {
    const limit = performance.now()+3000
    do {
      await delay(50)
      const {audio,status} = await request('status')
      assert.ok(!audio.failed,'No default game output')
      if (audio.running && audio.metrics.played>since && audio.metrics.first>0) {
        assert.equal(status.speed,1)
        assert.equal(audio.effectiveVolume,20)
        return audio
      }
    } while (performance.now()<limit)
    assert.fail('No game samples consumed')
  }
  try {
    assert.ok(first.status.paused && !first.audio.running)
    await request('event',{type:'menu'})
    await edit('user','volume',20)
    const {settings} = await edit('game','volume',40)
    assert.equal(settings.requested.volume,40)
    assert.equal(settings.actual.volume,20)
    await edit('game','muteFastForward',true)
    await request('event',{type:'resume'})
    const normal = await playing(first.audio.metrics.played)
    await key('fastForward',true)
    await delay(100)
    const fast = await request('status')
    assert.equal(fast.status.speed,4)
    assert.equal(fast.audio.running,false)
    assert.equal(fast.audio.metrics.depth,0)
    await key('fastForward',false)
    const restored = await playing(fast.audio.metrics.played)
    assert.ok(restored.stream>normal.stream)

    // Only the device-change indication is synthetic. Use the real queue,
    // stop, NTFS save, explicit Retry audio and reopen on the default device.
    await request('status',{loseOutput:true})
    await delay(150)
    const lost = await request('status')
    assert.equal(lost.audio.message,'Audio off · M Retry')
    assert.equal(lost.audio.metrics.depth,0)
    assert.equal((await key('a',true)).result,'posted')
    await delay(150)
    await key('a',false)
    const paused = await request('event',{type:'menu'})
    assert.ok(paused.status.frameNumber>lost.status.frameNumber && paused.audio.failed)
    const {stamp,revision} = (await request('slots',{action:'read'})).result
    const saved = await request('slots',{action:'save',stamp,revision,confirmed:'save',number:1,name:'Silent'})
    assert.equal(saved.result.status,'committed')
    assert.equal(saved.audio.failed,true)
    const retry = await request('retry-audio')
    assert.ok(!retry.audio.failed && !retry.audio.running && retry.audio.metrics.depth===0)
    await request('event',{type:'resume'})
    const resumed = await playing(retry.audio.metrics.played)
    assert.ok(resumed.stream>lost.audio.stream)
    assert.equal((await runner.close({destination:'home'})).code,0)
    assert.equal(runner.receipt.outcome,'committed')
    return {level:normal.volume,fastMuted:true,loss:'injected',slot:saved.result.status,
      streams:[normal,restored,resumed].map(({metrics:{played,first}})=>({played,first})),revision:runner.receipt.revision}
  } finally {
    opened.delivery.close()
    await runner.disconnect()
  }
}

export function outputSources(read,knownLocal,group) {
  assert.ok(['menu','game'].includes(group))
  const sources = {'terminal.mjs':`
    import assert from 'node:assert/strict'
    import {join} from 'node:path'
    import {setTimeout as delay} from 'node:timers/promises'
    import {playerServices,windowsController} from './src/app/app.mjs'
    import {openVerified} from './src/app/controller.mjs'
    import {warmMenuAudio} from './src/app/menu-audio.mjs'
    assert.equal(process.env.LOCALAPPDATA,${JSON.stringify(knownLocal)})
    await windowsController()
    ${memoryPaint}
    const result = await (${group==='menu'?menuCheck:gameCheck})()
    console.log(JSON.stringify({group:'${group}',...result}))
  `}
  if (group==='game') {
    const file = 'src/runtime/child.mjs'
    const code = read(file)
    const start = 'audio = gameAudio(player,'
    const status = "case 'status': break"
    for (const site of [start,status]) assert.equal(code.split(site).length,2)
    sources[file] = 'let loseOutput = false\n'+code.replace(start,`
      const changed = output.changed
      output.changed = () => {
        if (!loseOutput) return changed()
        loseOutput = false
        return true
      }
      ${start}`).replace(status,"case 'status': if (data.loseOutput) loseOutput = true; break")
  }
  return sources
}

if (import.meta.main) {
  const group = process.argv[2]
  withPlayerStage((read,local) => outputSources(read,local,group),({cwd,exe,env}) => {
    if (group==='game') fs.writeFileSync(join(cwd,'Tone.gba'),audioRom(),{flag:'wx'})
    const result = JSON.parse(execFileSync(exe,[],{cwd,env,encoding:'utf8',timeout:30000}))
    assert.equal(result.group,group)
    console.log(JSON.stringify(result))
  })
}
