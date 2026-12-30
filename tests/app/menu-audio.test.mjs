import {test} from 'node:test'
import assert from 'node:assert/strict'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {menuDevice, menuFeedback, menuStream, menuTiming, warmMenuAudio} from '../../src/app/menu-audio.mjs'
import {candidateSettings} from '../../src/app/graphics-settings.mjs'
import {loadCandidateAudio} from '../../src/systems/audio.mjs'
import {runApplication} from '../../src/app/application.mjs'
import {launchPagesV2} from '../../src/app/library.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {menuBuildStatus} from '../../src/app/probe.mjs'
import {openRunner} from '../fixtures/legacy-runner.mjs'
import {homeMenu} from '../../src/ui/screens/home.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {resolveSettingsV2} from '../../src/data/settings.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const key = (name, owner='menu') => ({type:'ui', owner, key:{name}})

test('the Windows menu worker keeps FFI chatter off the screen and preserves redirected warnings', async t => {
  const {Worker} = await import('node:worker_threads')
  const {once} = await import('node:events')
  for (const screen of [true,false]) {
    const worker = new Worker(new URL('../../src/app/menu-audio.mjs',import.meta.url),{
      workerData:{menuAudio:true,offline:true,screen},stderr:true,
      execArgv:['--experimental-ffi','--no-global-search-paths']
    })
    t.after(() => worker.terminate())
    let errors = ''
    worker.stderr.on('data',chunk => { errors += chunk })
    const exit = once(worker,'exit')
    const [state] = await once(worker,'message')
    assert.ok(state.ready)
    worker.postMessage({action:'close'})
    assert.deepEqual(await exit,[0])
    assert.equal(errors.includes('ExperimentalWarning: FFI'),!screen)
  }
})

test('Windows menu handoff releases queued output and skips reconnects until Pause', t => {
  let generation, opens = 0, queued = [], music = 0
  const device = menuDevice(() => ({lib:{close() {}}, functions:{
    sound_menu_start() { ++opens; return 0 },
    sound_device_changed:() => false,
    sound_menu_music(level) { music = level },
    sound_menu_command(ticket, cue, volume) { queued.push([cue, volume]); return 0 },
    sound_close() { queued = []; music = 0 }
  }}), {report:state => { generation = state.generation }})
  t.after(() => device.close())
  device.refresh()
  const home = generation
  const move = (owner, volume) => device.handle({action:'play',generation:owner,cue:'move',volume})
  device.handle({action:'music',generation,volume:40})
  move(home,40)
  assert.deepEqual([music,queued],[40,[[1,40]]])
  device.handle({action:'suspend'})
  device.refresh()
  assert.deepEqual([opens,music,queued],[1,0,[]])
  device.handle({action:'resume'})
  move(home,40)
  move(generation,20)
  assert.deepEqual([opens,music,queued],[2,0,[[1,20]]])
})

test('Pause settings explain live audio failure without changing the mute preference', async t => {
  const settings = resolveSettingsV2()
  const choice = {values:settings.requested, overrides:{}}
  const report = {...settings, system:'gba', errors:[], choices:{user:choice,game:choice}}
  const pane = {source:'kitty',protocol:'blocks',audio:{status:'available'}}
  const play = {audio:{failed:true}, preferences:async () => report}
  const page = await candidateSettings({pane, play, windows:true, selected:'muted'})
  t.after(() => page.close())
  assert.equal(page.preview.actual.muted,true)
  assert.match(page.model.description,/Playing silently.*Retry audio in Pause/)
  assert.equal(report.actual.muted,false)
  play.audio.failed = false
  await page.recheck(pane)
  assert.equal(page.preview.actual.muted,false)
  assert.equal(page.preview.reasons.muted,undefined)
})

test('Home paints while the console probe runs and selection reuses it without delaying the cue', async t => {
  const {dir:root} = storageFixture(t)
  const probe = Promise.withResolvers(), calls = []
  const pages = launchPagesV2({settingsMenu:() => assert.fail(), inspectCore:({system}) => {
    calls.push(system)
    return probe.promise
  }})
  const home = await pages.openMenu({kind:'home'}, {root})
  assert.equal(home.screen,'home')
  assert.deepEqual(calls,expectedSystems)
  probe.resolve({status:'ready'})
  const sounds = []
  const feedback = menuFeedback({root,open:()=>({play:(...event)=>sounds.push(event),cancel(){},close(){}})})
  feedback.update(home,null,true)
  const command = key('return')
  const cue = feedback.begin(home,command,42)
  const picker = await pages.consoleMenu({root})
  cue(await home.handle(command),picker)
  assert.deepEqual(sounds,[['accept',60,42]])
  for (const id of expectedSystems)
    assert.equal(picker.model.items.find(item => item.id === id)?.disabled,false)
  assert.deepEqual(picker.model.items.map(item => item.id),pages.systems.lineup().map(entry => entry.system))
  assert.deepEqual(calls,expectedSystems)
  await pages.resolve({kind:'demo',demo:'stripe-v1'},{root})
  assert.deepEqual(calls,[...expectedSystems,'gba'])
  await feedback.close()
})

test('changed bridges, failed probes and missing files cannot reuse a successful menu hint', async () => {
  let stamp = 'first', count = 0
  const status = menuBuildStatus(() => {
    if (++count === 2) throw Error('failed probe')
    return {status:'ready'}
  },() => stamp)
  const request = {system:'gba'}
  await Promise.all([status(request),status(request)])
  assert.equal(count,1)
  stamp = 'second'
  assert.equal((await status(request)).status,'failed')
  assert.equal((await status(request)).status,'ready')
  stamp = undefined
  await status(request)
  await status(request)
  assert.equal(count,5)
})

test('a failed warmup from an older build cannot evict its replacement', async () => {
  const first = Promise.withResolvers()
  let stamp = 1, calls = 0
  const status = menuBuildStatus(() => ++calls === 1 ? first.promise : {status:'ready'},() => stamp)
  const request = {system:'gba'}
  const old = status(request)
  stamp++
  assert.equal((await status(request)).status,'ready')
  first.resolve({status:'missing'})
  await old
  assert.equal((await status(request)).status,'ready')
  assert.equal(calls,2)
})

test('the controller cues committed menu actions and drops no-ops and failed routes', {timeout:5000}, async t => {
  const {dir:root} = storageFixture(t)
  const closed = Promise.withResolvers(), input = Promise.withResolvers()
  const events = [], screens = []
  const output = {play:(cue,volume)=>events.push([cue,volume]), cancel:()=>events.push('stop'),
    close:()=>events.push('close')}
  const openFeedback = options => menuFeedback({...options,open:()=>output})
  const pages = {openMenu:request=>request.kind==='library' ? {screen:'library'} : homeMenu({}),
    consoleMenu:()=>consoleMenu({gbaCount:0}),
    library:()=>{throw Error('failed route')}}
  const run = runApplication({kind:'home'}, {root,pages,openFeedback,resolve:()=>({screen:'home'}),
    openSession({onInput,pane}) {
      input.resolve(onInput)
      const view = {request(type,message) {
        assert.equal(type,'screen')
        screens.push(message.model)
        return memoryPaint(message)
      }}
      const measured = Promise.resolve().then(()=>pane.report({source:'kitty',state:{columns:80,rows:24}}))
      return {view,measured,closed:closed.promise,force:()=>closed.resolve({clean:false})}
    }})
  t.after(()=>closed.resolve({clean:true}))
  const failed = assert.rejects(run,/failed route/)
  const send = await input.promise
  async function tap(name) {
    for (const eventType of ['press','release']) send({type:'key',key:{name,eventType}})
    await nextTurn()
  }
  await nextTurn()
  await tap('home')
  assert.deepEqual(events,[])
  await tap('up')
  assert.equal(screens.at(-1).items[screens.at(-1).selected].id,'quit')
  await tap('down')
  await tap('return')
  assert.equal(screens.at(-1).title,'Select console')
  await tap('right')
  await tap('return')
  assert.match(screens.at(-1).notice,/coming soon/)
  await tap('escape')
  assert.deepEqual(events,['move','move','accept','move','error','back'].map(cue=>[cue,60]))
  await tap('return')
  const before = events.length
  await tap('return')
  await failed
  assert.deepEqual(events.slice(before),['stop','close'])
})

test('text, disabled sound, mute, zero, blur and return to play stay silent', async t => {
  const {dir:root} = storageFixture(t)
  const events = []
  const feedback = menuFeedback({root,open:()=>({
    play:(cue,volume,time)=>events.push([cue,volume,time]),cancel:()=>events.push('stop'),close() {}
  })})
  const home = homeMenu({}), console = consoleMenu({gbaCount:0})
  const choose = () => feedback.begin(home,key('return'),42)({kind:'console'},console)
  const user = {menuAudio:true, muted:false,volume:37}
  const edit = values => feedback.update({report:{choices:{user:{values:{...user,...values}}}}},null,true)
  edit({})
  assert.equal(feedback.begin(home,key('s','field'),10),undefined)
  assert.equal(feedback.begin(home,{type:'paste',text:'game'},11),undefined)
  assert.equal(feedback.begin(home,key('/'),12),undefined)
  const stale = feedback.begin(home,key('return'),41)
  feedback.cancel()
  feedback.update(home,null,true)
  stale({kind:'console'},console)
  choose()
  assert.deepEqual(events,['stop',['accept',37,42]])
  for (const change of [{menuAudio:false},{muted:true},{volume:0}]) {
    edit(change)
    choose()
    assert.equal(events.at(-1),'stop')
    edit({})
  }
  feedback.update(home,null,false)
  choose()
  feedback.update(home,null,true)
  feedback.update(undefined,{},true)
  choose()
  assert.deepEqual(events.slice(2),Array(5).fill('stop'))
  await feedback.close()
})

test('Home and Pause respect All games limits without raising quieter game cues', t => {
  const {dir:root} = storageFixture(t)
  const cues = []
  const feedback = menuFeedback({root, open:() => ({
    play:(_, volume) => cues.push(volume), cancel() {}, close() {}
  })})
  t.after(() => feedback.close())
  const home = homeMenu({}), next = consoleMenu({gbaCount:0})
  for (const [volume, muted] of [[80,false],[10,false],[80,true]]) {
    const user = {volume:20, muted, systems:{gba:{volume:70, muted:false}}}
    const settings = resolveSettingsV2({user,game:{volume,muted:false}})
    settings.choices = {user:{values:resolveSettingsV2({user}).requested}}
    for (const play of [{settings}, null]) {
      feedback.update(home, play, true)
      feedback.begin(home,key('return'))({kind:'console'}, next)
    }
  }
  assert.deepEqual(cues, [20,20,10,20])
})

test('a delayed menu device cannot delay Pause navigation or advance the cartridge', {timeout:10000}, async t => {
  const {dir:root} = storageFixture(t)
  const settings = resolveSettingsV2({user:{volume:37},game:{volume:21}})
  const playing = Promise.withResolvers(), closed = Promise.withResolvers()
  const held = Promise.withResolvers(), events = []
  let send, screen, audio
  function open() {
    // Hold only the offline worker's first report. Production code decides which cues to drop.
    process.once('worker', worker => {
      const [receive] = worker.listeners('message')
      worker.off('message',receive).once('message',state => {
        worker.on('message',receive)
        held.resolve(()=>receive(state))
      })
    })
    audio = warmMenuAudio({offline:true,trace:event=>events.push(event)})
    t.mock.method(audio,'play')
    return audio
  }
  const run = runApplication({kind:'open'}, {root,scripted:true,audioSink:'silent',
    resolve:()=>({screen:'ready',root,rom:keypadRom(),settings}),
    // Keep controller input on the legacy runner's scripted clock.
    openRunner:async options=>({...await openRunner(options),now:()=>2}),
    openFeedback:options=>menuFeedback({...options,open}),
    observe:playing.resolve,
    openSession({onInput,pane}) {
      send = onInput
      const view = {request(type,message) {
        if (type==='screen') screen = message.model
        return memoryPaint(message)
      }}
      const measured = Promise.resolve().then(()=>pane.report({epoch:1,source:'kitty',state:{columns:80,rows:24}}))
      return {view,measured,setRunner(){},closed:closed.promise,force:()=>closed.resolve({clean:false})}
    }})
  t.after(async ()=>{ closed.resolve({clean:true}); await run })
  const {game:{runner},play} = await Promise.race([playing.promise,run])
  t.after(()=>runner.disconnect())
  async function tap(name) {
    for (const eventType of ['press','release']) send({type:'key',key:{name,eventType}})
    await nextTurn()
  }
  await tap('escape')
  const release = await Promise.race([held.promise,run])
  const frame = screen.aside.frame
  const paused = play.status.frameNumber
  assert.equal(screen.selected,0)
  await tap('down')
  assert.equal(screen.selected,1)
  assert.deepEqual(audio.play.mock.calls.map(call=>call.result),[false])
  release()
  assert.equal(await audio.ready,true)
  await tap('up')
  assert.equal(screen.selected,0)
  for (const [selected,game] of [[1,{muted:true}],[2,{volume:0}]]) {
    Object.assign(settings,resolveSettingsV2({user:{volume:37},game}))
    send({type:'focus',focused:true})
    await tap('down')
    assert.equal(screen.selected,selected)
  }
  const {calls} = audio.play.mock
  assert.deepEqual(calls.map(call=>[...call.arguments.slice(0,2),call.result]),
    [['move',21,false],['move',21,true]])
  const advanced = await runner.request('advance',{},250)
  assert.equal(advanced.status.frameNumber,paused)
  assert.deepEqual((await runner.request('picture',{geometry:1})).result.pixels,frame.pixels)
  assert.equal(screen.aside.frame,frame)
  closed.resolve({clean:true})
  await run
  assert.deepEqual(events.map(event=>[event.cue,event.accepted]),[['move',calls[1].arguments[2]]])
  await runner.close()
})

function fixture(t) {
  const events = []
  const handle = loadCandidateAudio()
  const stream = menuStream(handle,{offline:true, trace:event=>events.push(event)})
  t.after(() => stream.close())
  function pull(frames = 2880) {
    const pcm = Buffer.alloc(frames*4,0xff)
    const count = handle.functions.sound_read(pcm,frames)
    assert.ok(pcm.subarray(count*4).every(n=>n===0))
    assert.equal(handle.functions.sound_underruns(),0)
    return {count,pcm}
  }
  return {stream,pull,events}
}

test('browsing plays a quiet loop under cues and respects the music switch, focus and gameplay', t => {
  const {stream,pull,events} = fixture(t)
  const {dir:root} = storageFixture(t)
  const feedback = menuFeedback({root,open:()=>stream})
  const home = homeMenu({})
  feedback.update(home,null,true)
  const first = pull(4800)
  assert.equal(first.count,4800)
  assert.ok(first.pcm.some(Boolean))
  assert.ok(stream.play('move',10))
  assert.equal(pull(4800).count,4800)
  stream.finish()
  assert.equal(events[0].outcome,'played')
  assert.ok(events[0].last-events[0].first < 18)
  // Complete a whole pass, including the cue, before comparing the loop seam.
  for (let i=2; i<216; i++) assert.equal(pull(4800).count,4800)
  assert.deepEqual(pull(4800).pcm,first.pcm)
  feedback.update(home,null,false)
  assert.equal(pull().count,0)
  feedback.update(home,null,true)
  assert.ok(pull().count)
  feedback.update(home,{settings:resolveSettingsV2()},true)
  assert.equal(pull().count,0)
  const values = resolveSettingsV2({user:{menuMusic:false}}).actual
  feedback.update({report:{choices:{user:{values}}}},null,true)
  assert.equal(pull().count,0)
  assert.ok(stream.play('move',10))
  const cue = pull()
  assert.equal(cue.count,18*48)
  assert.equal(cue.pcm.readInt16LE(),8)
})

test('the staged stream plays four short cues from idle with no game or prefill', t => {
  const {stream,pull,events} = fixture(t)
  const waveforms = new Set()
  for (const [cue,ms] of [['move',18],['accept',35],['back',24],['error',44]]) {
    assert.equal(pull().count,0)
    assert.ok(stream.play(cue))
    const {count,pcm} = pull()
    assert.equal(count,ms*48)
    assert.notEqual(pcm.readInt16LE(),0)
    waveforms.add(pcm.subarray(0,96).toString('hex'))
    stream.finish()
    const event = events.at(-1)
    assert.equal(event.cue,cue)
    assert.equal(event.outcome,'played')
    assert.ok(event.last > event.first && event.last - event.first < ms)
  }
  assert.equal(waveforms.size,4)
  assert.equal(events.length,4)
  assert.equal(menuTiming(events).eligible,4)
})

test('several callbacks preserve the first and last nonzero sample times after idle', t => {
  const {stream,pull,events} = fixture(t)
  for (let i=0;i<12;i++) assert.equal(pull(512).count,0)
  const accepted = performance.now()
  stream.play('accept',100,accepted)
  const buffers = []
  for (let i=0;i<4;i++) buffers.push(pull(512).pcm)
  const pairs = Buffer.concat(buffers)
  let last = pairs.length/4 - 1
  while (last >= 0 && !pairs.readInt16LE(last*4)) last--
  assert.notEqual(pairs.readInt16LE(),0)
  assert.ok(last > 3*512 && last < 35*48)
  stream.finish()
  assert.equal(events[0].outcome,'played')
  assert.equal(events[0].accepted,accepted)
  assert.ok(Math.abs(events[0].last - events[0].first - last/48) < .000002)
})

test('replacements and cancellations discard the entire old tail and retain sequence evidence', t => {
  const {stream,pull,events} = fixture(t)
  stream.play('move',80)
  const expected = pull().pcm
  stream.play('accept')
  assert.equal(pull(64).count,64)
  stream.play('move',80)
  assert.deepEqual(pull().pcm,expected)
  stream.play('error')
  assert.equal(pull(2).count,2)
  stream.cancel()
  assert.equal(pull().count,0)
  assert.equal(stream.play('move',0),false)
  assert.equal(stream.play('unknown'),false)
  stream.play('back')
  stream.finish()
  assert.deepEqual(events.map(e=>e.outcome),['played','replaced','played','cancelled','missing'])
  assert.throws(()=>menuTiming(events), /Missing complete menu cue/)
  const report = menuTiming(events.slice(0,-1))
  assert.deepEqual([report.eligible,report.replaced,report.cancelled],[2,1,1])
  assert.equal(new Set(events.map(e=>e.sequence)).size,events.length)
  stream.close()
  assert.equal(stream.play('move'),false)
})

test('nearest-rank onset includes every eligible cue and duration is strictly below 60 ms', () => {
  const events = Array.from({length:20}, (_,i) => {
    const first = i === 0 ? 120 : i === 1 ? 50 : i
    return {sequence:i+1, cue:'move', accepted:0, first, last:first+59.5, outcome:'played'}
  })
  assert.deepEqual(menuTiming(events),{eligible:20,replaced:0,cancelled:0,p95Ms:50,maxDurationMs:59.5})
  assert.throws(()=>menuTiming(events.slice(0,19)), /onset/)
  assert.throws(()=>menuTiming([...events, events[0]]), /repeated/)
  const event = events[1]
  assert.throws(()=>menuTiming([{...event,last:110}]), /duration/)
  for (const values of [{accepted:-1},{first:NaN},{first:0,accepted:1},{last:49},{last:null},
    {outcome:'missing'},{outcome:'cancelled',first:undefined},{outcome:'dropped'},{sequence:0}])
    assert.throws(()=>menuTiming([{...event,...values}]))
  assert.throws(()=>menuTiming([{...event,outcome:'replaced'}]), /No eligible/)
})

test('an unavailable output is released immediately', () => {
  const actions = []
  const result = menuStream({functions:{
    sound_menu_start:()=>1, sound_close:()=>actions.push('stop')
  },lib:{close:()=>actions.push('release')}})
  assert.equal(result,null)
  assert.deepEqual(actions,['stop','release'])
})

test('a missing menu output recovers without playing commands from an old device', t => {
  const reports = [], events = []
  let available = false, changed = false, native
  const device = menuDevice(() => {
    const {functions,lib} = loadCandidateAudio()
    native = functions
    changed = false
    return {lib,functions:{...functions, sound_device_changed:()=>changed,
      sound_menu_start:kind => available ? functions.sound_menu_start(kind) : -1}}
  },{offline:true, report:state=>reports.push(state), trace:event=>events.push(event)})
  t.after(()=>device.close())
  device.refresh()
  assert.equal(reports.at(-1).ready,false)
  available = true
  device.refresh()
  const old = reports.at(-1)
  assert.equal(old.ready,true)
  const play = generation => device.handle({generation,action:'play',cue:'error',volume:60})
  play(old.generation)
  const block = Buffer.alloc(64)
  assert.equal(native.sound_read(block,16),16)
  assert.ok(block.some(value=>value))
  changed = true
  available = false
  play(old.generation)
  assert.equal(reports.at(-1).ready,false)
  assert.deepEqual(events.map(e=>e.outcome),['cancelled'])
  available = true
  device.refresh()
  const current = reports.at(-1)
  assert.ok(current.ready && current.generation > old.generation)
  play(old.generation)
  assert.equal(native.sound_read(block,16),0)
  assert.ok(block.every(value=>!value))
  play(current.generation)
  device.handle({action:'cancel',generation:old.generation})
  assert.equal(native.sound_read(block,16),16)
  device.handle({action:'cancel',generation:current.generation})
  assert.equal(native.sound_read(block,16),0)
  assert.ok(events[1].sequence > events[0].sequence)
})

test('the controller warms off the input path and closes even during startup', {timeout:5000}, async () => {
  const first = warmMenuAudio({offline:true})
  assert.equal(first.play('accept'),false)
  await first.close()
  assert.equal(await first.ready,false)
  const events = []
  const owner = warmMenuAudio({offline:true,trace:event=>events.push(event)})
  try {
    assert.equal(await owner.ready,true)
    assert.ok(owner.play('move'))
    owner.cancel()
  } finally { await owner.close() }
  assert.deepEqual(events.map(e=>e.outcome),['cancelled'])
  assert.equal(owner.play('accept'),false)
})
