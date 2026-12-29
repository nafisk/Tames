import {test} from 'node:test'
import {EventEmitter} from 'node:events'
import {measureCandidatePane} from '../../src/terminal/pane.mjs'
import {strict as assert} from 'node:assert'
import {mkdtempSync, rmSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createTestRenderer} from '@opentui/core/testing'
import {ImageRenderable, NativeImagePool, rgbToHex} from '@opentui/core'
import {showPreview} from '../fixtures/preview.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {frameDelivery} from '../../src/runtime/frames.mjs'
import {playback} from '../../src/runtime/playback.mjs'
import {attach} from '../fixtures/v1-attach.mjs'
import {display, pictureSize, viewport, uploadSize} from '../../src/terminal/display.mjs'
import {gameCells} from '../../src/terminal/cells.mjs'
import {fitCells} from '../../src/terminal/fallback.mjs'
import {playSession} from '../../src/app/routes.mjs'
import {videoCounters} from '../../src/contracts/metrics.mjs'
import {pictures} from '../../src/terminal/view/picture.mjs'
import {illustrations} from '../../src/terminal/view/illustrations.mjs'
import {screenRows} from '../../src/terminal/view/view.mjs'
import {defaultPalette, defaultTheme, themes} from '../../src/contracts/themes.mjs'
import {homeArt, menuArt} from '../../src/ui/home-art.mjs'
import {layout,menuPage,screenText} from '../../src/ui/layouts/layout.mjs'
import {homeMenu,homeShortcuts} from '../../src/ui/screens/home.mjs'
import {consoleMenu} from '../../src/ui/screens/console.mjs'
import {libraryV2} from '../../src/ui/screens/library.mjs'
import {candidatePauseMenu} from '../../src/ui/screens/pause.mjs'
import {candidateSlotsMenu} from '../../src/ui/screens/slots.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'
import {previewSettings} from '../../src/app/preferences.mjs'

const rex={width:1672,height:896}
const dimensions=({pixelWidth,pixelHeight})=>[pixelWidth,pixelHeight]

test('Blocks centers the rendered frame within the visible grid when a shared PTY is wider', async t => {
  const view = await createTestRenderer({width:285,height:32})
  const {renderer} = view
  const pixels = new Uint32Array(240*160).fill(0xff123456)
  const screen = display(renderer,{pixels,width:240,height:160})
  let rows, reply
  const pane = measureCandidatePane({events:new EventEmitter(), waitMs:1,
    size:() => ({width:285, height:rows}),
    view:{async request(type, data) {
      if (type === 'resize') view.resize(data.width,data.height)
      if (type === 'control') {
        if (data.includes('\x1b[18t') && data.includes('\x1b[6n')) pane.observe(reply)
      }
      return {columns:renderer.width, rows:renderer.height}
    }}})
  t.after(async () => { pane.stop(); await view.dispose() })
  for (const [height, response, visible] of [
    [32,'\x1b[32;204R',204], [45,'\x1b[8;45;222t',222], [32,'\x1b[45;222R',285]
  ]) {
    rows = height
    reply = response
    const measured = await pane.refresh('resize')
    const out = screen.draw({layout:'Integer',video:'Sharp'},1,false,true,measured)
    assert.equal(out.video,'Blocks')
    await view.renderOnce()
    const [left,game,right] = view.captureSpans().lines[4].spans
    assert.equal(rgbToHex(game.bg),'#123456')
    assert.equal(left.text.length + game.text.length + right.text.length,visible)
    assert.ok(Math.abs(left.text.length - right.text.length) <= 1, JSON.stringify({visible, cols:renderer.width, left:left.text.length,right:right.text.length,box:out.box}))
  }
})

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
  const player={game,ui:{scene:0},clock:playback()}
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
    assert.equal(image(),source)
    assert.equal(Object.hasOwn(player.ui, 'style'), false)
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
  assert.equal(screen.draw().protocol,'blocks')
  assert.match(screen.draw().method, /Sixel size limit/)
  setPixels({width:240,height:163})
  assert.equal(screen.draw().protocol,'sixel')
  await view.renderOnce()
  assert.equal(image().height,160)
  setPixels(rex)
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

test('historical preview retries a busy slot on redraw and cycles to Fast after an image error',async t=>{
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

async function gamePicture(t, readState) {
  const {view,renderer,image,player} = await fixture(t)
  const writer = renderer.nativeSession
  const metrics = videoCounters()
  const state = readState ?? (() => writer.renderLib.sessionGetRendererState(writer.context,writer.session))
  const screen = pictures(renderer,state,metrics)
  const frame = {width:240,height:160,aspect:1.5,pixels:player.game.pixels}
  const pane = {epoch:1,source:'kitty',protocol:'kitty',pixels:rex,state:{columns:209,rows:56}}
  const footer = () => view.captureCharFrame().split('\n')[renderer.height-1].trim()
  t.after(() => screen.clear())
  return {view,image,frame,pane,screen,metrics,footer,state}
}

test('a busy pool skips only the ordinary picture and retries the newest pixels in Sharp', async t => {
  const {screen,frame,pane,metrics,image,footer,state} = await gamePicture(t)
  const delivery = frameDelivery({async request(type,data) {
    assert.equal(type,'frame')
    const output = await screen.show(data)
    return {...memoryPaint(data),...output,accepts:output.submitted}
  }},metrics)
  const target = delivery.bind({session:'play',branch:'a',geometry:pane.epoch})
  let ticket = 0, frameNumber = 1
  const show = (label,layout='Fit') =>
    delivery.offer(target,{pane,frame,frameNumber,label,layout,ticket:++ticket})
  let current = await show('Initial')
  assert.equal(current.submitted,true)
  for (const layout of ['Fit','Fill','Fit']) {
    ++frameNumber
    const previous = image(), caption = footer(), count = state().frameCount
    const stub = t.mock.method(NativeImagePool.prototype,'publishPixels',() => null)
    frame.pixels.fill(0xabcdef)
    const miss = await show('Dropped',layout)
    assert.deepEqual([miss.outcome,miss.submitted,miss.skipped,miss.protocol,miss.video],
      ['busy',false,true,'kitty','Sharp'])
    assert.equal(delivery.isCurrentPicture(miss),false)
    assert.equal(delivery.isCurrentPicture(current),true)
    assert.equal(stub.mock.callCount(),1)
    assert.equal(state().frameCount,count)
    assert.equal(image(),previous)
    assert.equal(footer(),caption)
    stub.mock.restore()

    frame.pixels.fill(0x445566 + frameNumber)
    current = await show('Newest',layout)
    assert.equal(delivery.isCurrentPicture(current),true)
    assert.deepEqual([current.submitted,current.skipped,current.protocol,current.video],[true,false,'kitty','Sharp'])
    assert.deepEqual([image().width,image().height],layout === 'Fill' ? [1672,880] : [1320,880])
    assert.match(footer(),/Newest/)
    assert.doesNotMatch(footer(),/retry G/)
    verifyNearest(image().raw(),frame.pixels,240,160)
  }
  assert.deepEqual(metrics.report(),{submitted:4,skipped:3,bytes:0,peakPending:0})
})

for (const kind of ['first','error']) test('a busy pool still submits a complete '+kind+' picture', async t => {
  const {screen,frame,pane,metrics,image,footer,view} = await gamePicture(t)
  t.mock.method(NativeImagePool.prototype,'publishPixels',() => null)
  const result = await screen.show({kind,pane,frame,frameNumber:1,force:true,label:'Required'})
  assert.deepEqual([result.submitted,result.skipped,result.protocol],[true,false,'blocks'])
  assert.equal(metrics.report().submitted,1)
  assert.equal(metrics.report().skipped,1)
  assert.ok(!image())
  assert.match(footer(),/Blocks · Upload failed · retry G.*Required/)
  assert.ok(view.captureSpans().lines[27].spans.some(span=>rgbToHex(span.bg)==='#123456'))
})

test('a busy pool and a stalled Blocks writer cannot confirm the first picture', async t => {
  const {screen,frame,pane,metrics} = await gamePicture(t,() => ({frameCount:0n}))
  t.mock.method(NativeImagePool.prototype,'publishPixels',() => null)
  await assert.rejects(screen.show({kind:'first',pane,frame,frameNumber:1}),/No complete terminal picture/)
  assert.equal(metrics.report().submitted,0)
})

for (const [fault, publish, reason, skipped] of [
  ['three consecutive busy slots', () => null, 'Upload failed', 3],
  ['an image error', () => { throw Error('simulated image failure') }, 'Image failed', 0]
]) test('play keeps Blocks after '+fault+' until G retries Sharp', async t => {
  const {view,image,frame,pane,screen,metrics,footer} = await gamePicture(t)
  const status = {reasons:[],speed:1}
  let frameNumber = 0, command
  const play = playSession({
    first:{status,audio:{}},settings:resolveSettings({}),
    delivery:{
      pull:(_,options) => screen.show({...options,frame,frameNumber:++frameNumber,kind:'ordinary'}),
      isCurrentPicture:receipt => receipt.submitted
    },
    runner:{ready:{info:{snapshots:true}},now:()=>0,request(type,data) {
      command = [type,data.action,data.retry]
      return {sequence:1,result:'control',status,audio:{}}
    }}
  },{pane})

  const initial = await play.draw()
  assert.equal(initial.video,'Sharp')
  const stub = t.mock.method(NativeImagePool.prototype,'publishPixels',publish)
  frame.pixels[0] = 0x998877
  for (let i = 1; i < skipped; ++i) {
    assert.equal((await play.draw()).outcome,'busy')
    assert.equal(play.output,initial)
    assert.equal(metrics.report().submitted,1)
  }
  const fallback = await play.draw()
  stub.mock.restore()
  assert.equal(metrics.report().skipped,skipped)
  assert.deepEqual([fallback.submitted,fallback.protocol,fallback.reason],[true,'blocks',reason])
  assert.ok(!image())
  assert.match(footer(),new RegExp('Blocks · '+reason+' · retry G'))
  assert.ok(view.captureSpans().lines[27].spans.some(span=>rgbToHex(span.bg)==='#123456'),
    'Blocks should show the game color in the middle row')

  frame.pixels[0] = 0xabcdef
  assert.equal((await play.draw(true)).protocol,'blocks')
  assert.match(footer(),/Pause to retry/)
  assert.doesNotMatch(footer(),/retry G/)
  assert.ok(!image())
  const action = await play.input({type:'key',key:{name:'g'}})
  assert.deepEqual(command,['key','video',true],'G should request a retry from the runner')
  assert.equal(action?.kind,'retry-video')
  // A retry refreshes the pane and discards the blocked picture surface.
  screen.clear()
  const recovered = await play.draw()
  assert.deepEqual([recovered.submitted,recovered.protocol,recovered.video],[true,'kitty','Sharp'])
  assert.match(footer(),/Retry video/)
  assert.doesNotMatch(footer(),/retry G/)
  assert.deepEqual([image().width,image().height],[1320,880])
  verifyNearest(image().raw(),frame.pixels,240,160)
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
  assert.ok(!view.captureCharFrame().includes('D Detach'))
  view.mockInput.pressKey('g')
  view.mockInput.pressKey('d')
  await renderer.closed
  const restored=attach('--test-rom',{dir})
  try{
    assert.deepEqual(restored.ui,{scene:0,layout:'Fill',hideHud:true})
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

test('Integer recognizes square pixels reported through the native float aspect', () => {
  const frame = {width:160, height:144, aspect:Math.fround(10/9)}
  for (const [width, height, zoom] of [[1200,688,4], [640,576,4], [160,144,1]]) {
    assert.deepEqual(pictureSize(width,height,'Integer',frame),
      {layout:'Integer', width:160*zoom, height:144*zoom, zoom})
  }
  assert.equal(pictureSize(639,576,'Integer',frame).zoom,3)
  assert.equal(pictureSize(1200,688,'Integer',{...frame,aspect:1.12}).layout,'Fit')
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
    const fallback = viewport(cols,rows,geometry,'Integer',false,undefined,canPad)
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

function verifyNearest({data, width, height}, pixels, w, h) {
  for (let y = 0; y < height; ++y) {
    const row = Math.floor((2*y + 1)*h / (2*height)) * w
    for (let x = 0; x < width; ++x) {
      const p = pixels[row + Math.floor((2*x + 1)*w / (2*width))] & 0xffffff
      const addr = (y * width + x) * 4
      const rgb = data[addr] * 65536 + data[addr + 1] * 256 + data[addr + 2]
      if (rgb !== p || data[addr + 3] !== 255)
        assert.fail('Incorrect nearest sample at ' + [x, y] + ' in ' + [width, height])
    }
  }
}

test('Sharp and Settings agree at integer and fractional sizes for each native geometry', async t => {
  const {view,renderer,image,setPixels} = await fixture(t)
  const state = {columns:100, rows:36, pixels:{width:800,height:576},capacity:8323072}
  view.resize(state.columns,state.rows)
  setPixels(state.pixels)
  const pane = {state,pixels:state.pixels,protocol:'kitty'}
  for (const [width,height] of [[240,160],[160,144],[320,240]]) {
    const pixels = Uint32Array.from({length:width*height},(_,i)=>0xff000000 | (i*177 & 0xffffff))
    const frame = {width,height,aspect:width/height,pixels}
    const screen = display(renderer,frame)
    for (const layout of ['Integer','Fit']) {
      const report = resolveSettings({game:{layout:layout.toLowerCase(),statusRow:true}})
      const preview = previewSettings(report,pane,frame)
      const output = screen.draw({layout,video:'Sharp'},1,false,true,pane)
      assert.equal(output.video,'Sharp')
      assert.equal(output.box.layout,layout)
      assert.deepEqual(output.box,preview.box)
      assert.equal(preview.caption,layout+' · Sharp')
      assert.doesNotMatch(preview.caption,/\d+×\d+/)
      await view.renderOnce()
      const raw = image().raw()
      assert.equal(raw.height%height===0,layout==='Integer')
      verifyNearest(raw,pixels,width,height)
    }
    screen.remove()
  }
  assert.throws(()=>pictureSize(800,576,'Fit',{width:160}))
  assert.throws(()=>gameCells(new Uint32Array(240*160)))
})

test('gallery palettes repaint text, zoomed menus and warnings without tinting saves or gameplay', async t => {
  const {view,renderer,image} = await fixture(t)
  const pane = {columns:209,rows:56,pixels:rex,protocol:'kitty',capacity:8323072}
  const menu = screenRows(renderer), art = illustrations(renderer)
  const colors = [0xff0e171e,0xffffc269,0xff86ebca,0xff112233]
  const pixels = Uint32Array.from({length:240*160},(_,i)=>colors[i%4])
  const frame = {width:240,height:160,pixels:pixels.slice(),id:'preview',capturedAt:0}
  const library = libraryV2({system:'gba',query:()=>({rows:[{key:'lake',label:'Lake'}],
    sort:'last-played',index:0,scroll:0}),read:()=>({action:'Resume',ref:{},frame})})
  await library.ready
  const saves = await candidateSlotsMenu({support:{enabled:true},slots:()=>({
    status:'ready',stamp:'ok',revision:1,slots:[1,2,3,4].map(number=>({number})),
    autosaves:[{...frame,number:'auto',ref:{hash:'preview'},frame:new Uint8Array(pixels.buffer)}]
  })})
  const models = [homeMenu({art:true},homeShortcuts).model,
    consoleMenu({pane,profiles:new Map([['gba',{count:1}]])}).model,library.model,
    {mode:'picker',top:0,itemOffset:0,prompt:true,title:'Add game',extensions:['.gb','.zip'],directory:'~/Downloads',items:[],
      field:{before:'Lake.gb',after:''},shortcuts:{full:[{key:'Enter',label:'Preview'}],short:[]}},
    candidatePauseMenu({title:'Lake',warning:'Save failed'}).model,saves.model]
  library.close()
  // Default banner uses Riptide; built-in sprites still key 0xff0e171e into the active base.
  const riptideBase = 0xff001c34
  assert.equal(defaultTheme, 'riptide')
  assert.equal(Object.hasOwn(themes, 'amber'), false)
  assert.ok(homeArt.banner.pixels.includes(riptideBase) && !homeArt.banner.pixels.includes(0xff0e171e))
  for (const sprite of ['gba', 'gamecube']) {
    assert.ok(homeArt[sprite].pixels.includes(0xff0e171e))
    const recolored = menuArt(sprite, defaultPalette)
    assert.ok(recolored.pixels.includes(riptideBase) && !recolored.pixels.includes(0xff0e171e))
  }
  const cases = [
    ...Object.entries(themes),
    [undefined, themes.riptide],
    ['amber', themes.riptide],
    ['unknown', themes.riptide]
  ]
  for (const [theme, values] of cases) {
    for (const model of models) {
      art.clear()
      const themed = theme === undefined ? model : {...model,theme}
      const page = layout(themed,{columns:80,rows:24,protocol:'blocks'})
      assert.ok(page.accepts)
      const plain = layout({...themed,color:false},{columns:80,rows:24,protocol:'blocks'})
      if (model.mode === 'deck' || model.mode === 'home') {
        const label = model.items[model.selected ?? 0].label
        assert.ok(page.plain[page.selectedRow].includes(label))
        assert.ok(plain.plain[plain.selectedRow].includes('▸ '+label))
        assert.equal(plain.art,undefined)
        if (model.mode === 'deck') assert.equal(page.art['console-0'].image,'gba')
      } else assert.equal(screenText(page,false),plain.plain.join('\n'))
      menu.draw(page,true)
      await view.renderOnce()
      const lines = view.captureSpans().lines
      const base = values.base.toLowerCase()
      const active = values.active.toLowerCase()
      assert.equal(rgbToHex(lines[0].spans[0].bg),base)
      if (model.mode === 'picker') {
        const cursor = lines.flatMap(line=>line.spans).find(span=>span.text === '|')
        assert.ok(cursor)
        assert.equal(rgbToHex(cursor.bg),base)
        assert.equal(rgbToHex(cursor.fg),values.detail.toLowerCase())
      } else {
        const marker = model.mode === 'deck' ? model.items[model.selected].label : '▸'
        const focus = lines[page.selectedRow].spans.find(span=>span.text.includes(marker))
        assert.ok(focus,model.title)
        if (rgbToHex(focus.bg) === base) assert.equal(rgbToHex(focus.fg),active)
        else {
          assert.equal(rgbToHex(focus.bg),active)
          assert.equal(rgbToHex(focus.fg),base)
        }
      }
      if (model.warning) {
        const error = lines.flatMap(line=>line.spans).find(span=>span.text.includes('Save failed'))
        assert.equal(rgbToHex(error.fg),values.error.toLowerCase())
      }
      const zoom = menuPage(themed,pane)
      assert.ok(zoom.lettering || zoom.labels?.length)
      assert.ok(await art.place(zoom,pane,model.aside?.frame))
      await view.renderOnce()
      art.finish(true)
      const images = renderer.root.getChildren().filter(node=>node instanceof ImageRenderable)
      if (zoom.art?.frame) {
        const preview = images.find(node=>node.height>4)
        verifyNearest(preview.image.raw(),pixels,240,160)
      } else {
        const {data} = images[0].image.raw()
        assert.ok(Buffer.from(data).includes(Buffer.from(base.slice(1)+'ff','hex')),model.title)
      }
    }
    art.clear()
    menu.clear()
    const game = display(renderer,frame)
    game.draw({layout:'Fit',video:'Fast'},1,false,true)
    await view.renderOnce()
    verifyNearest(image().raw(),pixels,240,160)
    game.remove()
  }
})

test('two previews without IDs can share bounds but never stale colors', async t => {
  const {view,renderer,image} = await fixture(t)
  const art = illustrations(renderer)
  const pane = {columns:209,rows:56,pixels:rex,protocol:'kitty',capacity:8323072}
  const page = {art:{frame:{x:0,y:0,width:40,height:20}}}
  for (const color of [0xff345678,0xffabcdef]) {
    const pixels = new Uint32Array(160*144).fill(color)
    assert.ok(await art.place(page,pane,{width:160,height:144,pixels}))
    await view.renderOnce()
    art.finish(true)
    verifyNearest(image().raw(),pixels,160,144)
  }
  art.clear()
})

test('every Sharp output pixel samples its source center for reduced, fractional and 4× sizes', async t => {
  const {view,player,image,start,setPixels} = await fixture(t)
  player.ui.layout = 'Fill'
  const pixels = player.game.pixels
  for (let i=0; i<pixels.length; ++i) pixels[i] = (i * 7919) | 0xff000000
  const before = pixels.slice()
  const screen = start()
  for (const [width,height] of [[1320,880],[1032,688],[960,640],[237,143],[541,377],[541,340]]) {
    setPixels({width,height})
    screen.draw(true)
    await view.renderOnce()
    const raw = image().raw()
    assert.deepEqual([raw.width,raw.height],[width,Math.round(height*55/56)])
    verifyNearest(raw, pixels, 240, 160)
  }
  player.ui.hideHud = true
  setPixels({width:960,height:640})
  screen.draw(true)
  await view.renderOnce()
  assert.deepEqual([image().width,image().height],[960,640])
  verifyNearest(image().raw(),pixels,240,160)
  view.mockInput.pressKey('g')
  view.mockInput.pressKey('p')
  await view.renderOnce()
  assert.equal(!!player.ui.smooth,false)
  assert.deepEqual([image().width,image().height],[240,160])
  verifyNearest(image().raw(), pixels, 240, 160)
  assert.deepEqual(pixels,before)
})

test('Blocks ignores unused XRGB bytes and keeps exact colors at native cell size', () => {
  const pixels = Uint32Array.of(0xff102030,0x12456789,0xff321abc,0x00456789,0x00ff00,0xff0000)
  const cells = gameCells(pixels,2,3)
  assert.deepEqual(cells[0], [['▀','#102030','#321abc'],[' ','#456789','#456789']])
  assert.deepEqual(cells[1], [[' ','#00ff00','#00ff00'],[' ','#ff0000','#ff0000']])
  assert.deepEqual(fitCells(cells,2,2),cells)
  assert.throws(() => gameCells(pixels,3,3))
})

test('native Fast and Sharp use the adapter dimensions', async t => {
  const testView = await createTestRenderer({width:80,height:25})
  t.after(() => testView.dispose())
  const {renderer} = testView
  Object.defineProperty(renderer,'capabilities',{get:()=>({kitty_graphics:true})})
  Object.defineProperty(renderer,'resolution',{get:()=>({width:640,height:500})})
  const pixels = Uint32Array.from({length:320*240}, (_, i) => i | 0xff000000)
  const screen = display(renderer,{pixels,width:320,height:240,aspect:4/3})
  t.after(() => screen.dispose())
  for (const dims of [[640,480],[320,240]]) {
    screen.draw({},0,false)
    await testView.renderOnce()
    const {image} = renderer.root.getChildren().find(c => c instanceof ImageRenderable)
    assert.deepEqual([image.width,image.height], dims)
    verifyNearest(image.raw(),pixels,320,240)
    screen.nextMode()
  }
})

test('large Sharp falls back to native without smoothing and reduced Blocks retain the source colors', async t => {
  const {view, player, image, start, setPixels} = await fixture(t)
  setPixels({width: 1920, height: 1280})
  Object.assign(player.ui, {smooth: true, layout: 'Fill', hideHud: true})
  const screen = start()
  assert.match(screen.draw().method, /Fast \(size limit\)/)
  await view.renderOnce()
  assert.deepEqual([image().width, image().height], [240,160])
  view.mockInput.pressKey('g')
  view.mockInput.pressKey('g')
  view.resize(80,24)
  screen.draw(true)
  await view.renderOnce()
  const lines = view.captureSpans().lines
  assert.equal(lines.length, 24)
  for (const line of lines) for (const span of line.spans) assert.equal(rgbToHex(span.bg), '#123456')
  assert.equal(player.ui.smooth, true)
})

test('Sixel receives all four original RGB colors before palette reduction',async t=>{
  const {view,player,caps,image,start,setPixels}=await fixture(t)
  view.resize(64,20)
  setPixels({width:256,height:140})
  Object.assign(caps,{kitty_graphics:false,sixel:true})
  Object.assign(player.ui,{video:'Sharp',layout:'Fill'})
  const colors=[0xffef372a,0xff0dec72,0xff1524ea,0xffefaa05]
  const source=Uint32Array.from({length:240*160},(_,i)=>colors[Math.floor(i%240/64)])
  player.game.pixels.set(source)
  const screen=start()
  assert.equal(screen.draw(true).protocol,'sixel')
  await view.renderOnce()
  const raw=image().raw()
  assert.deepEqual([raw.width,raw.height],[256,133])
  verifyNearest(raw,source,240,160)
  assert.deepEqual(player.game.pixels,source)
})
