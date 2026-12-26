import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createTestRenderer} from '@opentui/core/testing'
import {parseKeypress} from '@opentui/core'
import {attach} from './player.mjs'
import {playback} from './playback.mjs'
import {testRom} from './test-rom.mjs'
import {showPreview} from './terminal.mjs'

const space={source:'kitty', name:'space'}
function temp(t){
  const dir=mkdtempSync(join(tmpdir(),'gba-resume-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  return dir
}

test('Space accelerates only while held. A lost raw key release expires.',()=>{
  let now=0, buttons=0
  const clock=playback({fps:60,now:()=>now,run:(_,mask)=>buttons=mask})
  function step(){now+=100;clock.tick()}
  step()
  assert.equal(clock.frames,6)
  clock.key({source:'kitty',name:'right'},true)
  clock.key(space,true)
  step()
  clock.key({...space,repeated:true},true)
  step()
  assert.equal(clock.frames,54)
  assert.equal(buttons,1<<7)
  clock.key(space,false)
  step()
  assert.equal(clock.frames,60)
  assert.equal(buttons,1<<7)
  clock.key({source:'raw',name:'space'},true)
  step()
  step()
  assert.equal(clock.speed(),1)
  assert.equal(clock.frames,99)
})

test('OpenTUI handles Kitty reports, blur, resize and detach without sticky input',async t=>{
  const dir=temp(t)
  const view=await createTestRenderer({width:121,height:43,kittyKeyboard:true})
  const p=attach('--preview',{dir})
  t.after(()=>view.dispose())
  showPreview(view.renderer,p)
  const send=(report,action='keypress')=>view.renderer.keyInput.emit(action,
      parseKeypress(report,{useKittyKeyboard:true}))
  send('\x1b[32;1:1u')
  assert.equal(p.clock.speed(),4)
  send('\x1b[32;1:3u','keyrelease')
  assert.equal(p.clock.speed(),1)
  send('\x1b[32;1:1u')
  view.renderer.emit('blur')
  assert.equal(p.clock.speed(),1)
  view.renderer.emit('focus')
  send('\x1b[32;1:2u')
  assert.equal(p.clock.speed(),1)
  send('\x1b[32;1:1u')
  view.resize(90,30)
  assert.equal(p.clock.speed(),1)
  view.resize(121,43)
  view.mockInput.pressKey('3')
  view.mockInput.pressKey('v')
  send('\x1b[32;1:1u')
  view.mockInput.pressKey('d')
  await view.renderer.closed
  const restored=attach('--preview',{dir})
  assert.deepEqual(restored.ui,{style:2,scene:1})
  assert.equal(restored.clock.speed(),1)
  restored.close()
})

test('a checkpoint cannot be clobbered by a second writer or invalid input',t=>{
  const dir=temp(t)
  const p=attach('--preview',{dir})
  p.save()
  assert.throws(()=>attach('--preview',{dir}),/already open/)
  p.close()
  const file=join(dir,'demos','preview','preview.json')
  writeFileSync(file,'{broken')
  assert.throws(()=>attach('--preview',{dir}))
  assert.equal(readFileSync(file,'utf8'),'{broken')
  assert.ok(!existsSync(file+'.pid'))
})

test('a missing checkpoint blocks direct launch and resume without replacing cartridge data',t=>{
  const dir=temp(t)
  const path=join(dir,'Fixture file.gba')
  writeFileSync(path,testRom())
  let now=0
  const opts={dir,now:()=>now}
  const p=attach(path,opts)
  try {
    now=100
    p.clock.tick()
    p.save()
  } finally { p.close() }
  const file=join(dir,p.id+'.json')
  const ramPath=join(dir,p.id+'.srm')
  const last=join(dir,'last.json')
  const checkpoint=readFileSync(file)
  const ram=readFileSync(ramPath)
  const previous=readFileSync(last)
  assert.ok(ram[0]>0)
  rmSync(file)

  for(const arg of [path,undefined,'--resume']) {
    assert.throws(()=>attach(arg,opts).close(),/Missing checkpoint.*\.srm/)
    assert.ok(!existsSync(file))
    assert.ok(!existsSync(file+'.pid'))
    assert.deepEqual(readFileSync(ramPath),ram)
    assert.deepEqual(readFileSync(last),previous)
  }

  writeFileSync(file,checkpoint)
  const restored=attach(undefined,opts)
  try { assert.deepEqual(restored.game.ram(),ram) }
  finally { restored.close() }
})

test('real mGBA runs at 1×/4×/1×, restores frames, input and cartridge data across multiple restarts', t=>{
  const dir=temp(t)
  const romPath=join(dir,'Fixture file.gba')
  const rom=testRom()
  writeFileSync(romPath,rom)
  let now=0
  const opts={dir,now:()=>now}
  let p=attach(romPath,opts)
  t.after(()=>p.close())
  function second(){
    let before=p.clock.frames
    for(let i=0;i<100;i++){
      now+=10
      p.clock.tick()
    }
    const y=p.game.ram()[0]
    assert.equal(y,(p.clock.frames-2)%144)
    assert.equal(y,p.game.pixels.findIndex(v=>v!==0x102852)/240)
    assert.equal(p.game.ram()[1],1)
    return p.clock.frames-before
  }
  assert.equal(second(),59)
  p.clock.key(space,true)
  assert.equal(second(),239)
  p.clock.key(space,false)
  assert.equal(second(),60)
  p.ui.style=1
  p.clock.key({name:'x',source:'kitty'},true)
  p.clock.key(space,true)
  second()
  assert.ok(p.game.pixels.includes(0xffba18))
  for(let i=0;i<3;i++){
    const image=p.game.pixels.slice()
    const ram=p.game.ram()
    const frames=p.clock.frames
    p.save()
    p.close()
    assert.deepEqual(readFileSync(join(dir,p.id+'.srm')),ram)
    now+=60000
    p=attach(i%2?'--resume':undefined,opts)
    assert.equal(p.clock.frames,frames)
    assert.equal(p.clock.speed(),1)
    assert.equal(p.ui.style,1)
    assert.deepEqual(p.game.pixels,image)
    assert.deepEqual(p.game.ram(),ram)
    assert.ok([59,60].includes(second()))
    assert.ok(p.game.pixels.includes(0x4afbbd))
  }
  p.close()
  rom[500]=7
  writeFileSync(romPath,rom)
  assert.throws(()=>attach(undefined,opts),/changed/)
  const other=attach(romPath,opts)
  assert.equal(other.clock.frames,0)
  assert.notEqual(p.id,other.id)
  other.close()
})
