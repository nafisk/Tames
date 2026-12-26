import {test} from 'node:test'
import {equal} from 'node:assert/strict'
import {parseKeypress} from '@opentui/core'
import {openGame} from './mgba.mjs'
import {playback} from './playback.mjs'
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
