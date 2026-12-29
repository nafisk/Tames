import {test} from 'node:test'
import {deepEqual, equal, match, throws} from 'node:assert/strict'
import {setImmediate as nextTurn} from 'node:timers/promises'
import {EventEmitter} from 'node:events'
import {runApplication} from '../../src/app/application.mjs'
import {openGamepad} from '../../src/app/supervisor.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {lifecycle} from '../../src/runtime/lifecycle.mjs'
import {controls} from '../../src/ui/controls/controls.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {parseKeypress} from '@opentui/core'
import {mgba, openGame} from '../fixtures/mgba.mjs'
import {inputTimeline, playback} from '../../src/runtime/playback.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {nes} from '../../src/systems/nes.mjs'
import {gameRunner} from '../../src/runtime/runner.mjs'
import {keypadRom, keypadLog} from '../fixtures/keypad.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {terminalInput} from '../../src/terminal/input.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {bindings} from '../../src/ui/controls/bindings.mjs'
import {simulated} from '../fixtures/console.mjs'

// Reuse the fixture's cartridge header. This ARM loop copies the active-low
// KEYINPUT register to SRAM, so the test reads exactly what a game sees.
function inputRom() {
  const rom=testRom()
  const program=[
    0xe3a00301, // mov r0, #0x04000000
    0xe3a0140e, // mov r1, #0x0e000000
    0xe5d02130, // loop: ldrb r2, [r0, #0x130]
    0xe5c12000, // strb r2, [r1]
    0xe5d02131, // ldrb r2, [r0, #0x131]
    0xe5c12001, // strb r2, [r1, #1]
    0xeafffffa, // b loop
  ]
  program.forEach((word,i)=>rom.writeUInt32LE(word,0xc0+4*i))
  return rom
}

test('Kitty key presses and releases reach all ten GBA buttons through mGBA',t=>{
  const game=openGame(inputRom())
  t.after(()=>game.close())
  let now=0
  const clock=playback({now:()=>now,fps:game.fps,run:game.run})
  const codes={x:120,z:122,backspace:127,enter:13,right:'C',left:'D',up:'A',down:'B',s:115,a:97}
  function key(name,event) {
    const code=codes[name]
    const report=typeof code==='number' ? `\x1b[${code};1:${event}u` : `\x1b[1;1:${event}${code}`
    const k=parseKeypress(report,{useKittyKeyboard:true})
    clock.key(k,k.eventType==='press')
  }
  function pressed() {
    now+=40
    clock.tick()
    return ~game.ram().readUInt16LE(0) & 0x3ff
  }
  // Hardware bit order: A, B, Select, Start, Right, Left, Up, Down, R, L.
  const keys=['z','x','backspace','enter','right','left','up','down','s','a']
  equal(pressed(),0)
  for(const [bit,name] of keys.entries()){
    key(name,1)
    equal(pressed(),1<<bit,`press ${name}`)
    key(name,3)
    equal(pressed(),0,`release ${name}`)
  }
  for(const name of ['z','a','s','right'])key(name,1)
  equal(pressed(),0x311,'Z + A + S + Right')
  clock.reset()
  equal(pressed(),0)
})

// Expected bit order comes from the hardware register captured by the
// fixture, independently of the adapter's libretro bit translation.
const physical = ['z', 'x', 'backspace', 'return', 'right', 'left', 'up', 'down', 's', 'a']
async function sweep(map) {
  const player = mgba.open(keypadRom())
  try {
    player.step()
    player.step()
    const start = keypadLog(player.readMemory()).count
    const dt = 1000 / player.describe().fps
    const input = inputTimeline(gba, {controllerOrigin: 7000, runnerOrigin: 6000})
    const runner = gameRunner(player, {input, now: () => 1000})
    const keys=bindings({actual:{bindings:map}})
    const focus=inputFocus({source:'kitty',resolve:keys.resolve})
    focus.presented(focus.status().epoch)
    const codes=[122,120,127,13,'C','D','A','B',115,97]
    let receipt=0
    const parser=terminalInput(event=>{
      const command=focus.route(event,receipt)
      equal(command.type,'key')
      equal(runner.post({...command.data,at:receipt}),true)
    })
    function report(bit,at,type) {
      receipt=at
      const code=codes[bit]
      parser.push(Buffer.from(typeof code==='number'?
        '\x1b['+code+';1:'+type+'u':'\x1b[1;1:'+type+code))
    }
    const expected = []
    for (const bit of physical.keys()) {
      for (let ms = 0; ms <= 16; ms++) {
        const at = expected.length * dt + ms
        report(bit,at,1)
        report(bit,at+5,3)
        expected.push(1 << bit, 0)
        await runner.advance(1000 + expected.length * dt)
      }
    }
    parser.reset()
    const {samples} = keypadLog(player.readMemory())
    return {expected, actual: samples.slice(start),late:input.status().late}
  } finally { player.close() }
}

test('the hardware register sees every 5 ms tap at offsets 0–16 ms for all ten keys', async t => {
  const normal = await sweep(gba.bindings)
  deepEqual(normal.actual, normal.expected)
  t.diagnostic('Kitty reports · '+normal.actual.length+' hardware samples, '+normal.late+' edges at or behind the last sampled boundary')
  const swapped = await sweep({...gba.bindings, l: 's', r: 'a'})
  throws(() => deepEqual(swapped.actual, swapped.expected))
  equal(swapped.actual[8 * 34], 512)
})

test('a release-less terminal extends a held button from the active console profile',()=>{
  const map=bindings({actual:{bindings:simulated.bindings}})
  const focus=inputFocus({source:'legacy',profile:simulated,resolve:map.resolve})
  focus.presented(focus.status().epoch)
  const input=inputTimeline(simulated)
  for (const [at,repeated] of [[0,false],[120,true]]) {
    const event={type:'key',key:{name:'j',eventType:'press'}}
    const edge=focus.route(event,at).data
    equal(edge.action,'jump')
    equal(edge.repeated,repeated)
    input.post({...edge,at})
    deepEqual(input.sample(at+10,at?2:1),['jump'])
  }
  input.drain(269,()=>{})
  deepEqual(input.sample(269,3),['jump'])
  input.drain(270,()=>{})
  deepEqual(input.sample(270,4),[])
})

test('repeat, chords and separate taps are sampled once per button per frame', async t => {
  const player = mgba.open(keypadRom())
  t.after(() => player.close())
  player.step()
  player.step()
  const start = keypadLog(player.readMemory()).count
  const seen = []
  const input = inputTimeline(gba, {onApplied: event => seen.push(event)})
  const runner = gameRunner(player, {input, now: () => 0})
  const send = (action, at, down, repeated = false) => runner.post({action, at, down, repeated})
  send('a', 0, true)
  send('right', 0, true)
  send('l', 0, true)
  send('a', 1, true, true)
  send('a', 3, false)
  send('a', 6, true)
  send('a', 8, false)
  send('l', 19, false)
  send('right', 52, false)
  await runner.advance(80)
  deepEqual(keypadLog(player.readMemory()).samples.slice(start), [529, 16, 17, 0])
  deepEqual(seen.filter(event => event.action === 'a').map(e => e.frameNumber), [1, 2, 3, 4])
  deepEqual(input.status(), {pending: 0, late: 0})
})

test('edges received during catch-up reach the next sample and late delivery is counted', async () => {
  const samples = [], applied = []
  const input = inputTimeline(gba, {onApplied: edge => applied.push(edge)})
  const runner = gameRunner({describe: () => gba, step: held => samples.push(held)}, {
    input, now: () => 0, yieldStep() {
      if (samples.length === 1) {
        runner.post({action: 'b', at: 8, down: true})
        runner.post({action: 'b', at: 36, down: false})
      }
    }
  })
  await runner.advance(55)
  deepEqual(samples, [[], ['b'], []])
  equal(input.status().late, 1)
  equal(applied[0].frameNumber, 2)
  throws(() => runner.post({action: 'a', at: 2, down: true}), /order/)
  runner.post({action: 'a', at: 60, down: true})
  runner.pause(61)
  equal(runner.post({action: 'l', at: 70, down: true}), false)
  runner.resume(80)
  equal(runner.post({action: 'l', at: 79, down: true}), false)
  await runner.advance(100)
  deepEqual(samples.at(-1), [])
})

function speedFixture(speedMode = 'hold') {
  const changes = [], edges = [], frames = []
  const input = inputTimeline(gba, {speedMode, onApplied: edge => edges.push(edge)})
  const player = {describe: () => gba, step: held => frames.push(held)}
  const runner = gameRunner(player, {input, now: () => 0,
    onSpeed: (rate, at) => changes.push([rate, at])})
  const space = (at, down = true, repeated = false, source = 'kitty') =>
    runner.post({action: 'fastForward', at, down, repeated, source})
  return {runner, space, changes, frames, edges}
}

test('100 holds accelerate only held intervals and keep frames advancing', async () => {
  const {runner, space, changes, frames} = speedFixture()
  let gameMs = 0, lastFrameCount = 0
  for (let i = 0; i < 100; ++i) {
    const start = i * 100
    const hold = [5, 1, 0, 32, 79][i % 5]
    space(start)
    space(start + hold, false)
    const before = frames.length
    if (!i) {
      const tap = await runner.advance(5)
      equal(tap.gameMs, 20)
      equal(tap.speed, 1)
    }
    const status = await runner.advance(start + 100)
    gameMs += 100 + 3 * hold
    equal(Math.abs(status.gameMs - gameMs) < 1e-7, true)
    equal(status.activeMs, start + 100)
    equal(status.speed, 1)
    equal(status.frameNumber, Math.floor(gameMs * gba.fps / 1000))
    equal(frames.length > before, true)
    if (i % 10 === 9) {
      equal(frames.length - lastFrameCount > 59, true)
      lastFrameCount = frames.length
    }
  }
  equal(changes.length, 200)
  equal(frames.every(keys => keys.length === 0), true)
})

test('legacy repeats extend only the matching key and expiry splits a delayed tick', async () => {
  const {runner, space, changes, edges} = speedFixture()
  const press = (action, at, repeated = false) =>
    runner.post({action, at, down: true, source: 'legacy', repeated})
  press('a', 0)
  space(10, true, false, 'legacy')
  press('b', 20)
  press('a', 40, true)
  space(90, true, true, 'legacy')
  equal((await runner.advance(239)).speed, 4)
  equal((await runner.advance(240)).speed, 1)
  const finish = await runner.advance(500)
  equal(Math.abs(finish.gameMs - 1190) < 1e-7, true)
  deepEqual(changes, [[4, 10], [1, 240]])
  deepEqual(edges.filter(e => !e.down).map(e => [e.action, e.at]), [['b', 170], ['a', 190]])
  equal(press('a', 600, true), false)
  equal(space(601, true, true, 'legacy'), false)
  equal((await runner.advance(700)).speed, 1)
})

test('toggle accepts only distinct presses and clears on interruption and sleep', async () => {
  for (const source of ['kitty', 'legacy']) {
    const {runner, space} = speedFixture('toggle')
    space(1, true, false, source)
    space(2, true, true, source)
    space(3, true, false, source)
    if (source === 'kitty') space(5, false)
    equal((await runner.advance(201)).speed, 4)
    space(210, true, false, source)
    equal((await runner.advance(220)).speed, 1)
    if (source === 'kitty') space(221, false)
    space(401, true, false, source)
    equal((await runner.advance(402)).speed, 4)
    equal(runner.pause(403).speed, 1)
    runner.resume(500)
    equal(space(501, true, true, source), false)
    equal((await runner.advance(502)).speed, 1)
    space(503, true, false, source)
    equal((await runner.advance(504)).speed, 4)
    equal((await runner.advance(2000)).speed, 1)
  }
})

function padFixture(options) {
  const focus = inputFocus(options)
  let sequence = 0
  const sample = (held, device = 1) => focus.gamepad({device, sequence:++sequence, held})
  const paint = () => focus.presented(focus.status().epoch)
  const pane = focused => focus.route({type:'focus', focused}, 0)
  paint()
  return {focus, sample, paint, pane}
}

test('only the focused pane accepts one neutral pad, and held buttons cannot follow the owner', () => {
  const {focus, sample, paint, pane} = padFixture({owner:'menu'})
  deepEqual(sample([]), [])
  deepEqual(sample(['south']), [])
  equal(focus.route({type:'key', key:{name:'return'}}, 0).owner, 'menu')
  pane(true)
  deepEqual(sample(['south','down']), [])
  deepEqual(sample([]), [])
  deepEqual(sample(['south'], 2), [])
  deepEqual(sample(['south']), [{type:'ui', owner:'menu', key:{name:'return'}, repeated:false}])
  deepEqual(focus.gamepad({device:1, sequence:3, held:[]}), [])
  const old = focus.status().epoch
  focus.replace({session:'one', profile:gba})
  equal(focus.presented(old), false)
  paint()
  deepEqual(sample(['south']), [])
  deepEqual(sample([]), [])
  equal(sample(['south'])[0].data.action, 'a')
  focus.replace({session:'two', profile:gba})
  paint()
  deepEqual(sample(['south']), [])
  focus.replace({owner:'menu'})
  paint()
  deepEqual(sample([]), [])
  equal(sample(['east'])[0].type, 'cancel')
  focus.show('capture')
  paint()
  sample([])
  deepEqual(sample(['south']), [])
})

test('pad buttons bypass remaps, filter unsupported controls and keep Pause separate', () => {
  const settings = resolveSettings({user:{bindings:{a:'x',b:'z'}}})
  const {focus, sample, paint, pane} = padFixture({profile:gba, resolve:bindings(settings).resolve})
  pane(true)
  deepEqual(sample(['menu']), [])
  sample([])
  equal(focus.route({type:'key', key:{name:'x'}}, 1).data.action, 'a')
  const physical = ['south','east','menu','options','leftShoulder','rightShoulder','up','down','left','right']
  const actions = ['a','b','start','select','l','r','up','down','left','right']
  const edges = down => actions.map(action => ({type:'key', data:{action, down, repeated:false, source:'pad'}}))
  deepEqual(sample([...physical,'west','north']), edges(true))
  deepEqual(sample(physical), [])
  deepEqual(sample([]), edges(false))
  deepEqual(sample(['south','leftStick']), [{type:'key',data:{action:'menu',down:true,repeated:false,source:'pad'}}])
  equal(focus.status().owner, 'pause')
  paint()
  sample([])
  equal(sample(['south'])[0].owner, 'pause')
  equal(focus.resume().data.type, 'resume')
  paint()
  deepEqual(sample([]), [])
  focus.replace({session:'other',profile:{buttons:['x','y']}})
  paint()
  deepEqual(sample(['west','north','leftShoulder','south']).map(edge => edge.data.action), ['x','y'])
})

test('RT and Space share 4× holds and toggles on GBA and NES without reaching game buttons', async () => {
  for (const profile of [gba, nes]) for (const speedMode of ['hold','toggle']) {
    const {sample, pane} = padFixture({profile})
    pane(true)
    sample([])
    const input = inputTimeline(profile, {speedMode})
    const runner = gameRunner({describe:() => profile, step:held => deepEqual(held, [])}, {input, now:() => 0})
    function trigger(at, down) {
      const [edge] = sample(down ? ['rightTrigger'] : [])
      deepEqual(edge.data, {action:'fastForward', down, repeated:false, source:'pad'})
      runner.post({...edge.data, at})
    }
    const space = (at, down, source = 'kitty') => runner.post({action:'fastForward', at, down, source})
    trigger(0, true)
    space(10, true, 'legacy')
    equal((await runner.advance(200)).speed, 4)
    equal(runner.status().frameNumber, Math.floor(profile.fps * 0.8))
    trigger(210, false)
    equal((await runner.advance(220)).speed, speedMode === 'hold' ? 1 : 4)
    space(230, true)
    trigger(240, true)
    trigger(250, false)
    equal((await runner.advance(260)).speed, speedMode === 'hold' ? 4 : 1)
    space(270, false)
    equal((await runner.advance(280)).speed, 1)
    trigger(290, true)
    equal((await runner.advance(300)).speed, 4)
    equal(runner.pause(310).speed, 1)
    runner.resume(320)
    trigger(330, false)
    equal((await runner.advance(340)).speed, 1)
  }
})

test('RT is inert in menus and on profiles without 4× playback', () => {
  const {focus, sample, pane, paint} = padFixture({owner:'menu'})
  pane(true)
  sample([])
  deepEqual(sample(['rightTrigger']), [])
  equal(sample(['rightTrigger','down'])[0].key.name, 'down')
  sample([])
  focus.replace({profile:simulated})
  paint()
  deepEqual(sample(['rightTrigger']), [])
  equal(inputTimeline(simulated).post({action:'fastForward', at:0, down:true, source:'pad'}), false)
})

test('legacy expiry and either release order leave the other source held', () => {
  const input = inputTimeline(gba)
  const post = (source, at, down) => input.post({source, action:'left', at, down})
  post('legacy', 0, true)
  post('pad', 1, true)
  input.drain(300, () => {})
  deepEqual(input.sample(300, 1), ['left'])
  deepEqual(input.sample(320, 2), ['left'])
  post('kitty', 325, true)
  post('pad', 330, false)
  deepEqual(input.sample(350, 3), ['left'])
  post('pad', 351, true)
  post('kitty', 352, false)
  deepEqual(input.sample(370, 4), ['left'])
  post('pad', 380, false)
  deepEqual(input.sample(400, 5), [])
  post('pad', 410, true)
  post('legacy', 420, true)
  post('pad', 430, false)
  input.drain(569, () => {})
  deepEqual(input.sample(569, 6), ['left'])
  input.drain(570, () => {})
  deepEqual(input.sample(570, 7), [])
})

test('blur consumes a fresh wake press and disconnect requires Resume even after reconnect', () => {
  const {focus, sample, paint, pane} = padFixture({profile:gba})
  pane(true)
  sample([])
  equal(sample(['right'])[0].data.action, 'right')
  pane(false)
  deepEqual(sample(['right','south']), [])
  pane(true)
  paint()
  deepEqual(sample([]), [])
  equal(sample(['south'])[0].data.action, 'wake')
  deepEqual(sample(['south','right']), [])
  deepEqual(sample([]), [])
  equal(sample(['right'])[0].data.action, 'right')
  pane(false)
  deepEqual(sample(null), [{type:'event', data:{type:'menu'}}])
  pane(true)
  paint()
  deepEqual(sample(['south'], 2), [])
  deepEqual(sample([], 1), [])
  deepEqual(sample(['south','left'], 2), [])
  deepEqual(sample([], 2), [])
  equal(focus.status().paused, true)
  equal(sample(['south'], 2)[0].owner, 'pause')
  equal(focus.resume().data.type, 'resume')
  paint()
  deepEqual(sample([], 2), [])
  equal(focus.status().wake, false)
})

test('Controls explains fallback and the test screen keeps physical holds apart from keys', () => {
  const report = resolveSettings()
  report.choices = {user:{values:report.actual}}
  const list = controls(report, {scope:'user', legacy:true})
  match(list.model.description, /keyboard.*focus/)
  match(list.model.description, /left stick to Pause.*Menu for Start, Options for Select/)
  const testPage = list.handle({type:'ui', key:{name:'return'}})
  const {sample, pane} = padFixture({owner:'pad'})
  pane(true)
  sample([])
  testPage.handle({type:'pad',key:{name:'left'},down:true})
  for (const command of sample(['left','leftStick'])) testPage.handle(command)
  testPage.handle({type:'pad',key:{name:'left'},down:false})
  deepEqual(testPage.model.items.map(item => item.label), ['Left (left)','Pause (leftStick)'])
  for (const command of sample([])) testPage.handle(command)
  equal(testPage.model.items[0].label, 'Press a button')
})

test('Test controls retains input ownership if disconnect invalidates a queued Back', () => {
  const {focus, pane, sample, paint} = padFixture({paused:true})
  pane(true)
  focus.show('pad')
  paint()
  sample([])
  deepEqual(sample(['east']), [{type:'cancel', owner:'pad'}])
  const pending = focus.status().inputEpoch
  sample(null)
  paint()
  equal(focus.status().inputEpoch > pending, true)
  equal(focus.status().owner, 'pad')
  deepEqual(focus.route({type:'key', key:{name:'escape'}}, 1), {type:'cancel', owner:'pad'})
  equal(focus.status().owner, 'pause')
})

function terminalFixture(t) {
  const closed = Promise.withResolvers()
  t.after(() => closed.resolve({clean:true}))
  let send, screen, refresh
  function openSession({onInput, pane}) {
    send = onInput
    const view = {request(type, message) {
      if (type === 'screen') screen = message.model
      return memoryPaint(message)
    }}
    let epoch = 0
    refresh = () => pane.report({epoch:++epoch,source:'kitty',state:{columns:80,rows:24}})
    const measured = Promise.resolve().then(refresh)
    return {view, measured, setRunner(){}, closed:closed.promise, force:() => closed.resolve({clean:false})}
  }
  return {openSession, refresh:() => refresh(), close:() => closed.resolve({clean:true}), get screen() { return screen },
    focus:focused => send({type:'focus', focused}),
    key:(name,eventType='press') => send({type:'key',key:{name,eventType}})}
}

async function playFixture(t) {
  const terminal = terminalFixture(t)
  const pipe = Object.assign(new EventEmitter(), {setEncoding() { return this }, write(){}, destroy(){}})
  const child = Object.assign(new EventEmitter(), {stdio:[null,null,null,pipe]})
  const tty = {isTTY:true,fd:0}
  const openPad = receive => openGamepad(receive, {platform:'darwin',env:{},input:tty,output:tty,
    local:() => true, launch:() => child})
  const frames = [], muted = []
  let time = 0, sequence = 0
  const now = () => time
  const runner = gameRunner({describe:() => gba, step:buttons => frames.push(buttons)},
    {input:inputTimeline(gba), now})
  const life = lifecycle(runner, {resetAudio:value => muted.push(value)})
  const ready = {session:'game', branch:'one', info:{...gba, snapshots:true}}
  const picture = {width:1,height:1,aspect:1,pixels:new Uint32Array(1)}
  function request(action, data, at = time) {
    const result = action === 'picture' ? picture : action === 'key' ? life.key({...data,at}) : life.event(data.type,{...data,at})
    return {...ready, sequence:++sequence, type:'result', action, geometry:data.geometry,
      result, status:life.status(), audio:{}}
  }
  const playing = Promise.withResolvers()
  const run = runApplication({kind:'open'}, {openSession:terminal.openSession, openPad,
    resolve:() => ({screen:'ready',settings:resolveSettings()}),
    openRunner:() => ({ready, request, now}), observe:playing.resolve})
  const {play} = await Promise.race([playing.promise,run])
  return {terminal, pipe, child, frames, muted, life, play, run, advance:at => runner.advance(time = at)}
}

test('a pad Back interrupted by blur keeps Pause search in control until the next Back', async t => {
  const {terminal, pipe, life, play, run} = await playFixture(t)
  terminal.focus(true)
  pipe.emit('data','ready\n1 1 \n1 2 leftStick\n1 3 \n')
  await nextTurn()
  terminal.key('/')
  terminal.key('/','release')
  await nextTurn()
  equal(play.focus.status().owner, 'field')
  pipe.emit('data','1 4 east\n')
  terminal.focus(false)
  await nextTurn()
  pipe.emit('data','1 5 \n')
  terminal.focus(true)
  terminal.refresh()
  await nextTurn()
  equal(!!terminal.screen.field, true)
  equal(play.focus.status().owner, 'field')
  terminal.key('escape')
  terminal.key('escape','release')
  await nextTurn()
  equal(terminal.screen.field, undefined)
  equal(play.focus.status().owner, 'pause')
  deepEqual(life.status().reasons, ['menu','wake'])

  terminal.key('/')
  await nextTurn()
  equal(play.focus.status().owner, 'field')
  pipe.emit('data','1 6 east\n1 7 \n')
  await nextTurn()
  equal(terminal.screen.field, undefined)
  equal(play.focus.status().owner, 'pause')
  deepEqual(life.status().reasons, ['menu','wake'])
  pipe.emit('data','1 8 east\n')
  await nextTurn()
  equal(play.focus.status().owner, 'play')
  deepEqual(life.status().reasons, ['wake'])
  terminal.close()
  await run
})

test('RT clears on blur, waits for neutral and wake, and stops on stick click', async t => {
  const {terminal, pipe, life, play, run, advance} = await playFixture(t)
  terminal.focus(true)
  pipe.emit('data','ready\n1 1 \n1 2 rightTrigger\n')
  equal((await advance(20)).speed, 4)
  terminal.focus(false)
  equal(life.status().speed, 1)
  terminal.focus(true)
  terminal.refresh()
  await nextTurn()
  await play.draw()
  pipe.emit('data','1 3 rightTrigger,up\n1 4 \n1 5 rightTrigger\n')
  equal((await advance(40)).speed, 1)
  equal(life.status().paused, false)
  pipe.emit('data','1 6 \n1 7 rightTrigger\n')
  equal((await advance(60)).speed, 4)
  pipe.emit('data','1 8 leftStick,rightTrigger\n')
  await nextTurn()
  equal(play.focus.status().owner, 'pause')
  equal(life.status().speed, 1)
  terminal.close()
  await run
})

test('interactive helper loss freezes play and silences both sources without an observer', async t => {
  const {terminal, pipe, child, frames, muted, life, play, run, advance} = await playFixture(t)
  pipe.emit('data','ready\n1 1 \n1 2 right\n')
  terminal.key('z')
  await advance(20)
  deepEqual(frames.at(-1), ['a'])
  terminal.focus(true)
  pipe.emit('data','1 3 \n1 4 right,rightTrigger\n')
  terminal.key('space')
  terminal.key('space','release')
  await advance(200)
  deepEqual(frames.at(-1), ['right','a'])
  equal(life.status().speed, 4)
  child.emit('error', Error('Pipe lost'))
  await nextTurn()
  equal(play.focus.status().owner, 'pause')
  match(terminal.screen.warning, /disconnected/)
  deepEqual(life.status().reasons, ['menu'])
  equal(life.status().speed, 1)
  equal(muted.at(-1), true)
  terminal.key('return')
  await nextTurn()
  equal(life.status().paused, false)
  terminal.key('z','repeat')
  await advance(240)
  deepEqual(frames.at(-1), [])
  terminal.close()
  await run
})

test('the application drops queued pad presses on blur and keeps scripted menus keyboard-only', async t => {
  for (const scripted of [false,true]) {
    const terminal = terminalFixture(t)
    const seen = [], handled = []
    let receive
    const page = {screen:'home', model:{items:[]}, handle:command => { handled.push(command.key.name) }}
    const run = runApplication({kind:'home'}, {scripted, openSession:terminal.openSession,
      resolve:() => ({screen:'home'}), pages:{openMenu:() => page},
      openPad:callback => { receive = callback }, onGamepad:event => seen.push(event)})
    await nextTurn()
    terminal.key('up')
    await nextTurn()
    deepEqual(handled, ['up'])
    if (scripted) equal(receive, undefined)
    else {
      terminal.focus(true)
      const sample = held => receive({device:1,sequence:seen.length+1,held})
      sample([])
      sample(['down'])
      await nextTurn()
      sample([])
      sample(['south'])
      terminal.focus(false)
      await nextTurn()
      deepEqual(handled, ['up','down'])
      equal(seen.length, 4)
    }
    terminal.close()
    await run
  }
})
