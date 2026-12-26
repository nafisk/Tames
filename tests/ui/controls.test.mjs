import {test} from 'node:test'
import {deepEqual, equal, throws} from 'node:assert/strict'
import {parseKeypress} from '@opentui/core'
import {mgba, openGame} from '../../src/systems/mgba/mgba.mjs'
import {inputTimeline, playback} from '../../src/runtime/playback.mjs'
import {gba} from '../../src/systems/profile.mjs'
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

test('100 holds account for only their own duration while the display skips redraws', async () => {
  const {runner, space, changes, frames} = speedFixture()
  let gameMs = 0, draws = 0, lastDraw = 0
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
      equal(frames.length - lastDraw > 59, true)
      lastDraw = frames.length
      ++draws
    }
  }
  equal(draws, 10)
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
