import {test} from 'node:test'
import {strict as assert} from 'node:assert'
import {createTestRenderer} from '@opentui/core/testing'
import {ImageRenderable} from '@opentui/core'
import {scale2x} from './scale2x.mjs'
import {display} from './display.mjs'

test('Scale2x rounds only matching diagonal corners and never changes the source',()=>{
  const source=Uint32Array.of(0,1,0, 1,7,2, 0,2,0)
  const before=source.slice()
  const output=new Uint32Array(36)
  function center() {
    assert.equal(scale2x(source,3,output),output)
    return [output[14],output[15],output[20],output[21]]
  }
  assert.deepEqual(center(),[1,7,7,2])
  assert.deepEqual(source,before)
  source[3]=2
  source[5]=1
  assert.deepEqual(center(),[7,1,2,7])
  source[7]=1
  assert.deepEqual(center(),[7,7,7,7],'a straight stroke stays unbroken')
})

test('Scale2x clamps borders and preserves isolated detail',()=>{
  assert.deepEqual([...scale2x(Uint32Array.of(9),1)],[9,9,9,9])
  const source=Uint32Array.of(1,2, 2,1)
  assert.deepEqual([...scale2x(source,2)],[
    1,1,2,2,
    1,2,1,2,
    2,1,2,1,
    2,2,1,1,
  ])
  const dot=scale2x(Uint32Array.of(0,0,0, 0,1,0, 0,0,0),3)
  assert.equal(dot.reduce((a,b)=>a+b),4)
})

test('OpenTUI switches Scale2x on static frames for each palette and bypasses non-Sharp modes',async t=>{
  const view=await createTestRenderer({width:60,height:21})
  const {renderer}=view
  let resolution={width:480,height:336}
  Object.defineProperty(renderer,'capabilities',{get:()=>({kitty_graphics:true})})
  Object.defineProperty(renderer,'resolution',{get:()=>resolution})
  const pixels=new Uint32Array(240*160)
  pixels[1]=pixels[240]=0xffffff
  const before=pixels.slice()
  const screen=display(renderer,{pixels})
  t.after(async()=>{screen.dispose();await view.dispose()})
  const ui={style:0}
  async function draw(method) {
    assert.equal(screen.draw(ui,0,false).method,method)
    await view.renderOnce()
    const children=renderer.root.getChildren()
    assert.equal(children.length,1)
    return children.find(c=>c instanceof ImageRenderable)?.image?.raw()
  }
  const pixel=(raw,x,y)=>raw.data.slice((y*raw.width+x)*4,(y*raw.width+x+1)*4)
  for(const style of [0,1,2]){
    ui.style=style
    const original=await draw('Kitty Sharp')
    ui.smooth=true
    const filtered=await draw('Kitty Sharp Scale2x')
    assert.deepEqual([filtered.width,filtered.height],[480,320])
    assert.deepEqual(pixel(filtered,2,2),pixel(original,2,0))
    assert.notDeepEqual(pixel(filtered,2,2),pixel(original,2,2))
    assert.deepEqual(pixel(filtered,3,2),pixel(original,2,2))
    ui.smooth=false
    assert.deepEqual((await draw('Kitty Sharp')).data,original.data)
  }
  ui.smooth=true
  ui.style=0
  resolution={width:960,height:672}
  const large=await draw('Kitty Sharp Scale2x')
  assert.deepEqual([large.width,large.height],[960,640])
  assert.deepEqual([...pixel(large,5,5)],[255,255,255,255])
  assert.deepEqual([...pixel(large,6,5)],[0,0,0,255])
  screen.nextMode()
  assert.equal((await draw('Kitty Fast')).width,240)
  screen.nextMode()
  assert.equal(await draw('Blocks'),undefined)
  screen.nextMode()
  assert.equal((await draw('Kitty Sharp Scale2x')).width,960)
  ui.style=3
  assert.equal(await draw('Blocks'),undefined)
  ui.style=0
  resolution=null
  assert.equal((await draw('Kitty Sharp')).width,240)
  assert.deepEqual(pixels,before)
})
