import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createTestRenderer} from '@opentui/core/testing'
import {ImageRenderable, NativeImagePool} from '@opentui/core'
import {showPreview} from './ui/preview.mjs'
import {playback} from './playback.mjs'
import {attach} from './player.mjs'
import {viewport, uploadSize} from './display.mjs'

const rex={width:1672,height:896}
const dimensions=({pixelWidth,pixelHeight})=>[pixelWidth,pixelHeight]

test('the measured Rex pane supports 3:2 fit, edge-to-edge stretch and whole pixels',()=>{
  const size=(mode,hide)=>dimensions(viewport(209,56,rex,mode,hide))
  assert.deepEqual(size('Fit'),[1320,880])
  assert.deepEqual(size('Fit',true),[1344,896])
  assert.deepEqual(size('Fill'),[1672,880])
  assert.deepEqual(size('Fill',true),[1672,896])
  assert.deepEqual(size('Integer'),[1200,800])
  assert.deepEqual(viewport(209,56,rex,'Fit'),{
    left:22,top:0,width:165,height:55,pixelWidth:1320,pixelHeight:880,
  })
  assert.deepEqual(dimensions(viewport(120,60,{width:1200,height:1200},'Fit')),[1200,800])
  assert.equal(viewport(90,30,null).width,87)
})

test('resizes never crop a frame and oversize uploads remain bounded',()=>{
  for (const [cw,ch] of [[8,16],[10,21],[14,14],[18,34]]) {
    for (const [cols,rows] of [[15,6],[80,24],[209,56],[70,182],[2000,450]]) {
      for(const mode of ['Fit','Integer','Fill']){
        const box=viewport(cols,rows,{width:cw*cols,height:ch*rows},mode)
        assert.ok(box.left>=0 && box.top>=0 && box.width>0 && box.height>0)
        assert.ok(box.left+box.width<=cols && box.top+box.height<rows)
        const size=uploadSize(box,'Sharp')
        assert.ok(size.width*size.height<=1_500_000)
        assert.deepEqual(uploadSize(box,'Fast'),{width:240,height:160})
      }
    }
  }
})

async function fixture(t) {
  const view=await createTestRenderer({width:209,height:56})
  t.after(()=>view.dispose())
  const {renderer}=view
  const caps={kitty_graphics:true,multiplexer:'none',terminal:{name:'rex'}}
  let pixels=rex
  Object.defineProperty(renderer,'resolution',{get:()=>pixels})
  Object.defineProperty(renderer,'capabilities',{get:()=>caps})
  const image=()=>renderer.root.getChildren().find(c=>c instanceof ImageRenderable)?.image
  const game={pixels:new Uint32Array(240*160).fill(0x123456)}
  const player={game,ui:{style:0,scene:0},clock:playback()}
  const start=()=>showPreview(renderer,player)
  return {view,renderer,player,caps,image,start,setPixels:value=>{pixels=value}}
}

test('all 38,400 GBA pixels reach Sharp with correct channels, opacity and nearest scaling',async t=>{
  const {view,player,image,start,renderer}=await fixture(t)
  const data=player.game.pixels
  for(let i=0;i<data.length;i++)data[i]=((i*177) ^ 0x5a90c4)&0xffffff
  const screen=start()
  await view.renderOnce()
  const source=image()
  const {width,height,data:rgba}=source.raw()
  assert.deepEqual([width,height],[1320,880])
  for(let y=0;y<160;y++)for(let x=0;x<240;x++){
    const color=data[y*240+x]
    const at=(Math.floor((y+.5)*height/160)*width+Math.floor((x+.5)*width/240))*4
    assert.equal((rgba[at]<<16)|(rgba[at+1]<<8)|rgba[at+2],color)
    assert.equal(rgba[at+3],255)
  }
  player.clock.tick()
  screen.draw()
  await view.renderOnce()
  assert.equal(image(),source,'a static frame must not be re-uploaded')
  for(const key of ['2','3','1']){
    view.mockInput.pressKey(key)
    await view.renderOnce()
    assert.equal(image().width,1320)
    assert.equal(image().raw().data[3],255)
  }
  view.mockInput.pressKey('g')
  await view.renderOnce()
  assert.equal(image().width,240)
  assert.deepEqual([...image().raw().data.slice(0,4)],[90,144,196,255])
  view.mockInput.pressKey('g')
  await view.renderOnce()
  assert.equal(image(),undefined)
  view.mockInput.pressKey('g')
  await view.renderOnce()
  assert.equal(image().width,1320)
  assert.equal(renderer.root.getChildren().length,2)
})

test('late pixel reports, capability loss, tmux, Sixel and tiny splits recover while paused',async t=>{
  const {view,renderer,caps,image,start,setPixels}=await fixture(t)
  setPixels(null)
  const screen=start()
  await view.renderOnce()
  assert.equal(image().width,240)
  setPixels(rex)
  screen.draw()
  await view.renderOnce()
  assert.equal(image().width,1320)
  renderer.emit('blur')
  caps.multiplexer='tmux'
  renderer.emit('capabilities')
  await view.renderOnce()
  assert.equal(image(),undefined)
  assert.ok(view.captureCharFrame().includes('Blocks'))
  caps.multiplexer='none'
  caps.kitty_graphics=false
  caps.sixel=true
  setPixels(null)
  assert.equal(screen.draw().protocol,'blocks')
  setPixels(rex)
  assert.equal(screen.draw().protocol,'sixel')
  await view.renderOnce()
  assert.equal(image().height,880)
  view.resize(11,4)
  await view.renderOnce()
  assert.match(view.captureCharFrame(),/Paused/)
  caps.kitty_graphics=true
  view.resize(209,56)
  renderer.emit('focus')
  await view.renderOnce()
  assert.ok(view.captureCharFrame().includes('Kitty Sharp'))
  assert.equal(renderer.root.getChildren().length,2)
})

test('busy image slots drop a frame and image errors can be retried without losing the game',async t=>{
  const {view,start,image,player}=await fixture(t)
  const publish=NativeImagePool.prototype.publishPixels
  const stub=t.mock.method(NativeImagePool.prototype,'publishPixels',()=>null)
  const screen=start()
  await view.renderOnce()
  assert.ok(!image())
  stub.mock.mockImplementation(publish)
  screen.draw()
  await view.renderOnce()
  assert.ok(image())
  stub.mock.mockImplementation(()=>{throw Error('simulated image failure')})
  assert.equal(screen.draw(true).protocol,'blocks')
  await view.renderOnce()
  assert.ok(view.captureCharFrame().includes('retry G'))
  stub.mock.restore()
  view.mockInput.pressKey('g')
  await view.renderOnce()
  assert.equal(image().width,240)
  assert.equal(player.game.pixels[0],0x123456)
})

test('saved layout and HUD survive detach while video capabilities are negotiated afresh',async t=>{
  const dir=mkdtempSync(join(tmpdir(),'termgba-display-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const {view,renderer,image}=await fixture(t)
  const player=attach('--test-rom',{dir})
  showPreview(renderer,player)
  view.mockInput.pressKey('f')
  view.mockInput.pressKey('h')
  await view.renderOnce()
  assert.deepEqual([image().width,image().height],[1672,896])
  assert.ok(!view.captureCharFrame().includes('Daylight'))
  view.mockInput.pressKey('g')
  view.mockInput.pressKey('d')
  await renderer.closed
  const restored=attach('--test-rom',{dir})
  try{
    assert.deepEqual(restored.ui,{style:0,scene:0,layout:'Fill',hideHud:true})
    assert.equal(restored.clock.speed(),1)
  }finally{restored.close()}
})
