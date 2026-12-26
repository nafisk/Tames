import {test} from 'node:test'
import {deepEqual, equal, throws} from 'node:assert/strict'
import {parseKeypress} from '@opentui/core'
import {mgba, openGame} from './mgba.mjs'
import {inputTimeline, playback} from './playback.mjs'
import {gba} from './host/profile.mjs'
import {gameRunner} from './host/runner.mjs'
import {keypadRom, keypadLog} from './fixtures/keypad.mjs'
import {testRom} from './test-rom.mjs'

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
  const keys=['x','z','backspace','enter','right','left','up','down','s','a']
  equal(pressed(),0)
  for(const [bit,name] of keys.entries()){
    key(name,1)
    equal(pressed(),1<<bit,`press ${name}`)
    key(name,3)
    equal(pressed(),0,`release ${name}`)
  }
  for(const name of ['x','a','s','right'])key(name,1)
  equal(pressed(),0x311,'X + A + S + Right')
  clock.reset()
  equal(pressed(),0)
})

// Expected bit order comes from the hardware register captured by the
// fixture, independently of the adapter's libretro bit translation.
const physical = ['x', 'z', 'backspace', 'return', 'right', 'left', 'up', 'down', 's', 'a']
async function sweep(bindings) {
  const player = mgba.open(keypadRom())
  try {
    player.step()
    player.step()
    const start = keypadLog(player.readMemory()).count
    const dt = 1000 / player.describe().fps
    const input = inputTimeline(gba, {controllerOrigin: 7000, runnerOrigin: 6000})
    const runner = gameRunner(player, {input, now: () => 1000})
    const expected = []
    for (const [bit, key] of physical.entries()) {
      const action = Object.keys(bindings).find(name => bindings[name] === key)
      for (let ms = 0; ms <= 16; ms++) {
        const at = expected.length * dt + ms
        runner.post({action, at, down: true})
        runner.post({action, at: at + 5, down: false})
        expected.push(1 << bit, 0)
        await runner.advance(1000 + expected.length * dt)
      }
    }
    const {samples} = keypadLog(player.readMemory())
    return {expected, actual: samples.slice(start)}
  } finally { player.close() }
}

test('the hardware register sees every 5 ms tap at offsets 0–16 ms for all ten keys', async () => {
  const normal = await sweep(gba.bindings)
  deepEqual(normal.actual, normal.expected)
  const swapped = await sweep({...gba.bindings, l: 's', r: 'a'})
  throws(() => deepEqual(swapped.actual, swapped.expected))
  equal(swapped.actual[8 * 34], 512)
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
