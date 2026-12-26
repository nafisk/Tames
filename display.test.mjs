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
import {pictureSize, viewport, uploadSize} from './display.mjs'

const rex={width:1672,height:896}
const dimensions=({pixelWidth,pixelHeight})=>[pixelWidth,pixelHeight]

test('the measured Rex pane supports 3:2 fit, edge-to-edge stretch and whole pixels',()=>{
  const size=(mode,hide)=>dimensions(viewport(209,56,rex,mode,hide))
  assert.deepEqual(size('Fit'),[1320,880])
  assert.deepEqual(size('Fit',true),[1344,896])
  assert.deepEqual(size('Fill'),[1672,880])
  assert.deepEqual(size('Fill',true),[1672,896])
  assert.deepEqual(size('Integer'),[1200,800])
  const fit = viewport(209,56,rex,'Fit')
  assert.deepEqual([fit.left, fit.top, fit.width, fit.height], [22,0,165,55])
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

test('picture size before rounding follows the reference pane and adapter aspect', () => {
  const size = (mode, row = 32, frame) => {
    const result = pictureSize(1200, 720 - row, mode, frame)
    return [Math.round(result.width), Math.round(result.height)]
  }
  assert.deepEqual(size('Fit'), [1032,688])
  assert.deepEqual(size('Fill'), [1200,688])
  assert.deepEqual(size('Integer'), [960,640])
  assert.deepEqual(size('Fit',0), [1080,720])
  assert.deepEqual(size('Fit',0,{width:320,height:240,aspect:4/3}), [960,720])
  const wide = {width:160,height:160,aspect:2}
  assert.deepEqual(size('Fit',0,wide), [1200,600])
  assert.deepEqual(size('Integer',0,wide), [960,480])
  assert.equal(pictureSize(900,700,'Integer',{width:256,height:240,aspect:4/3}).layout,'Fit')
  assert.throws(() => pictureSize(100, 100, 'Fit', {height: 0}))
})

test('Integer keeps the entire raster and names the reason for a fallback', () => {
  const pixels = {width:1200, height:714}
  const box = viewport(120,34,pixels,'Integer')
  assert.deepEqual([box.left,box.top,box.width,box.height], [12,1,96,31])
  assert.deepEqual([box.zoom,box.contentWidth,box.contentHeight], [4,960,640])
  assert.deepEqual(box.padding, {left:0,right:0,top:5,bottom:6})
  assert.equal(box.gridAdjusted,true)
  for (const [cols,rows,geometry,canPad] of [[80,24,null,true],[20,10,{width:160,height:160},true],
    [120,34,pixels,false],[120,34,{width:1199,height:714},true]]) {
    const fallback = viewport(cols,rows,geometry,'Integer',false,{},canPad)
    assert.equal(fallback.layout,'Fit')
    assert.ok(fallback.reason)
    assert.deepEqual(dimensions(fallback), dimensions(viewport(cols,rows,geometry,'Fit')))
  }
})

test('OpenTUI receives 960 × 640 unchanged inside the padded 96 × 31 image', async t => {
  const {view,player,setPixels,start,image} = await fixture(t)
  view.resize(120,34)
  setPixels({width:1200,height:714})
  player.ui.layout = 'Integer'
  const screen = start()
  await view.renderOnce()
  assert.equal(screen.draw().output,'960×640')
  const {data,width,height} = image().raw()
  assert.deepEqual([width,height],[960,651])
  for (const y of [0,4,5,644,645,650]) {
    const pos = y * width * 4
    assert.deepEqual([...data.slice(pos,pos+4)], y < 5 || y >= 645 ? [14,23,30,255] : [18,52,86,255])
  }
})
