import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from '../fixtures/storage.mjs'
import {openView} from '../../src/app/controller.mjs'
import {layout,cellTools} from '../../src/ui/layouts/layout.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {paintScreen} from '../../src/ui/screen.mjs'

const library = {
  title:'Library', subtitle:'Recently played', playing:true, selected:89, color:false,
  items:Array.from({length:100},(_,i) => ({label:i+' 東京🗝️'.repeat(50), action:i===89?'Resume':'Play'})),
  hint:'↑ ↓ Move    Enter Choose    Esc Back',aside:{label:'Last saved frame',lines:['Picture']}
}
const sizes = [[209,56],[80,24],[64,20],[11,5],[12,4]]
for (const [columns,rows] of sizes) test('OpenTUI text-only capture at '+columns+' × '+rows,async t => {
  const {root} = storageFixture(t)
  const path = join(root,'capture')
  const fd = fs.openSync(path,'w')
  const view = await openView({fd,width:columns,height:rows})
  fs.closeSync(fd)
  t.after(() => view.disconnect())
  const receipt = await view.request('screen',{epoch:2,model:library})
  assert.ok(receipt.submitted)
  assert.equal(receipt.epoch,2)
  assert.equal(receipt.columns,columns)
  assert.equal(receipt.rows,rows)
  const same = await view.request('screen',{epoch:3,model:library})
  assert.ok(same.submitted)
  const colored = await view.request('screen',{epoch:4,model:{...library,title:'Favourites',color:true}})
  assert.equal(colored.submitted,true)
  await view.close()
  const raw = fs.readFileSync(path,'utf8')
  const page = layout(library,{columns,rows})
  assert.equal(page.plain.length,rows)
  for (const line of page.plain) assert.ok(cellTools().width(line) <= columns)
  assert.doesNotMatch(raw,/\x1b_Ga=T/)
  if (columns<12 || rows<5) {
    assert.equal(receipt.accepts,false)
    assert.match(raw,/Enlarge/)
    assert.match(raw,/Detach/)
    assert.doesNotMatch(raw,/Resume/)
  } else {
    assert.equal(receipt.wide,columns===209)
    assert.equal(receipt.accepts,true)
    assert.ok(receipt.top>0 && receipt.top+receipt.count>89)
    assert.match(page.plain[page.selectedRow],/▸ 89 東京.*Resume/)
    assert.match(raw,/Resume/)
    assert.match(raw,/89/)
    assert.match(raw,/Enter/)
    // OpenTUI may skip spaces with absolute cursor moves on a diff.
    const text = raw.replace(/\x1b\[[0-9;?]*[a-z]/gi,'').replace(/\s/g,'')
    assert.equal(text.includes('Lastsavedframe'),columns===209)
  }
})

test('untrusted names stay on one line and graphemes do not split or hide actions', () => {
  const {clip,width} = cellTools()
  assert.equal(clip('a\u0301bcd',2),'a\u0301…')
  assert.equal(clip('森森森',4),'森…')
  const name = '\x1b[31m\n\u202e東京\t👩🏽‍🌾'.repeat(12)
  for (const widthMethod of ['wcwidth','unicode','unicode-wide']) {
    for (const columns of [12,18,33,64,113,209]) {
      const page = layout({...library,items:[{label:name,action:'Play'}]}, {columns,rows:30,widthMethod})
      assert.match(page.plain[page.selectedRow],/▸ .*Play/)
      for (const row of page.plain) {
        assert.ok(cellTools(widthMethod).width(row) <= columns)
        assert.doesNotMatch(row,/[\p{Cc}\p{Bidi_Control}]/u)
      }
    }
  }
  assert.equal(width('東京'),4)
})

function navigation() {
  const focus = inputFocus({source:'kitty',resolve:k=>k.name==='d'?'detach':'a'})
  focus.push('confirm')
  const calls = []
  const view = {request(_,data) {
    const job = Promise.withResolvers()
    calls.push({finish:(fields={}) => job.resolve({epoch:data.epoch,submitted:true,accepts:true,...fields})})
    return job.promise
  }}
  const paint = () => paintScreen(view,focus,library)
  const size = (columns,rows) => focus.route({type:'resize',columns,rows},0)
  function tap(name) {
    const result = focus.route({type:'key',key:{name,eventType:'press'}},1)
    focus.route({type:'key',key:{name,eventType:'release'}},2)
    return result
  }
  return {focus,paint,calls,size,tap}
}

test('only the newest acknowledged screen accepts input after a resize',async () => {
  const {paint,calls,tap,size,focus} = navigation()
  const old = paint()
  size(11,5)
  calls[0].finish()
  assert.equal((await old).visible,false)
  assert.equal(tap('return'),undefined)
  assert.equal(tap('d').data.action,'detach')
  focus.failure(true)
  assert.equal(tap('d'),undefined)
  const tiny = layout({...library,failed:true},{columns:11,rows:5})
  assert.match(tiny.plain.join(' '),/Save failed.*Enlarge/)
  assert.doesNotMatch(tiny.plain.join(' '),/Detach/)
  size(80,24)
  assert.equal(tap('return'),undefined)
  const obsolete = paint(), next = paint()
  calls[1].finish()
  assert.equal((await obsolete).visible,false)
  assert.equal(tap('return'),undefined)
  calls[2].finish()
  assert.equal((await next).visible,true)
  assert.equal(tap('return').owner,'recovery')
})

test('a clipped consequence or failed repaint cannot authorize a confirmation',async () => {
  const model = {title:'Discard',consequence:'Unsaved progress will be lost.',items:[{label:'Exit'},{label:'Cancel'}]}
  const page = layout(model,{columns:12,rows:5})
  assert.equal(page.accepts,false)
  assert.match(page.plain.join(' '),/Enlarge/)
  const full = layout(model,{columns:64,rows:20})
  assert.equal(full.accepts,true)
  assert.match(full.plain.join(' '),/Unsaved progress will be lost/)
  const {paint,calls,tap} = navigation()
  const dropped = paint()
  calls[0].finish({submitted:false})
  assert.equal((await dropped).visible,false)
  assert.equal(tap('return'),undefined)
  const clipped = paint()
  calls[1].finish({accepts:false})
  await clipped
  assert.equal(tap('return'),undefined)
  assert.equal(tap('escape').type,'cancel')
})

test('a burst of resizes submits only the current screen after a stalled repaint',async () => {
  const {paint,calls,size,tap} = navigation()
  const jobs = Array.from({length:100},(_,i) => {
    size(64+i,24)
    return paint()
  })
  assert.equal(calls.length,1)
  calls[0].finish()
  assert.equal((await jobs[0]).visible,false)
  assert.equal(calls.length,2)
  assert.equal(tap('return'),undefined)
  calls[1].finish()
  const results = await Promise.all(jobs)
  assert.equal(results.filter(row => row.visible).length,1)
  assert.equal(results.at(-1).visible,true)
  assert.equal(tap('return').owner,'confirm')
})

import {openMenu,repairMenu} from '../../src/ui/screens/home.mjs'
import {checkSetup} from '../../src/ui/screens/setup.mjs'
import {parseCommand} from '../../src/app/cli.mjs'
import {imageBox} from '../../src/terminal/view/illustrations.mjs'
import {homeArt} from '../../src/ui/home-art.mjs'
import {expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {libraryEntry,updateCatalog} from '../../src/data/library/catalog.mjs'
import {hideGame} from '../../src/data/library/activity.mjs'
import {game as identity} from '../fixtures/records.mjs'

const press = (page,name) => page.handle({type:'ui',key:{name}})
const cancel = page => page.handle({type:'cancel'})

test('Home and empty Library remain navigable without a build or writing anything',async t => {
  const f = storageFixture(t)
  const options = {root:f.dir,inspect:async()=>({status:'missing'}),
    reconcile:()=>assert.fail('must not migrate')}
  for (const args of [[],['--menu']]) {
    const page = await openMenu(parseCommand(args),options)
    assert.equal(page.screen,'home')
    assert.equal(page.model.subtitle,'Games for your Terminal')
    assert.deepEqual(page.model.items.map(item=>item.label),['Select console','Settings','Quit'])
    assert.deepEqual(press(page,'/'),{kind:'search',view:'library'})
    assert.equal(press(page,'return').kind,'console')
    press(page,'down')
    assert.equal(press(page,'return').kind,'settings')
    press(page,'end')
    assert.equal(press(page,'return').kind,'quit')
    assert.equal(cancel(page).kind,'quit')
  }
  const list = await openMenu(parseCommand(['library']),options)
  assert.equal(list.screen,'library')
  assert.deepEqual(list.catalog.entries,[])
  const failed = await openMenu(parseCommand(['--resume']),options)
  assert.equal(failed.error,true)
  assert.match(failed.message,/npm run core/)
  assert.deepEqual(f.snapshot(),[])
  await updateCatalog(f.dir,data=>{data.entries.push(libraryEntry(identity,'/a.gba',1))})
  const before = f.snapshot()
  assert.deepEqual((await openMenu({kind:'home'},options)).model.items.map(item=>item.id),['console','settings','quit'])
  assert.equal((await openMenu({kind:'library'},options)).catalog.entries.length,1)
  assert.deepEqual(f.snapshot(),before)
  await hideGame(f.dir,identity)
  assert.deepEqual((await openMenu({kind:'home'},options)).model.items.map(item=>item.id),['console','settings','quit'])
})

test('Check setup uses the live terminal and device readings, displays fixes and returns to its caller',async t => {
  const f = storageFixture(t), calls = []
  const pane = {pixels:{width:1672,height:896},audio:{status:'no-output'},releases:'unsupported',
    graphics:'kitty',focus:'supported'}
  const page = await checkSetup({root:f.dir,pane,back:'recovery',probes:{run:async (command,args) => {
    calls.push(command)
    return {status:'ok',output:JSON.stringify(expectedBuild)}
  }}})
  assert.deepEqual(calls,[process.execPath])
  assert.equal(page.report.audio.status,'no-output')
  assert.equal(page.report.focus.status,'supported')
  assert.equal(page.model.items[3].action,'1672 × 896')
  press(page,'end')
  const text = layout(page.model,{columns:64,rows:20}).plain.join(' ').replace(/\s+/g,' ')
  assert.match(text,/Choose an output device in System Settings and retry sound\./)
  press(page,'up')
  assert.match(page.model.description,/repeat controls/)
  assert.equal(press(page,'return').kind,'retry-setup')
  assert.equal(cancel(page).kind,'recovery')
  assert.equal(cancel(repairMenu('recovery')).kind,'recovery')
  assert.deepEqual(f.snapshot(),[])
})

test('the wide menu uses local banner, handheld and traveler artwork without a duplicate arrow',async t => {
  const f = storageFixture(t)
  const pane = {columns:209,rows:56,protocol:'kitty',pixels:{width:1672,height:896}}
  const page = await openMenu({kind:'home'},{root:f.dir,pane,inspect:async()=>({status:'missing'})})
  const first = layout(page.model,pane)
  assert.match(first.plain[first.selectedRow],/Select console/)
  assert.doesNotMatch(first.plain[first.selectedRow],/▸/)
  assert.ok(new Set(homeArt.handheld.pixels).size>150)
  for (const [id,area] of Object.entries(first.art)) {
    const {left,top,width,height} = imageBox(homeArt[id],area,pane)
    assert.ok(left>=0 && top>=0 && left+width<=pane.columns && top+height<=pane.rows)
  }
  press(page,'down')
  const next = layout(page.model,pane)
  assert.ok(next.art.traveler.y > first.art.traveler.y)
  assert.equal(next.art.traveler.y+1,next.selectedRow)
  const small = layout(page.model,{columns:80,rows:24})
  assert.equal(small.art,undefined)
  assert.match(small.plain.join(' '),/Games for your Terminal.*▸ Settings/)
})

import {pauseMenu} from '../../src/ui/screens/pause.mjs'
import {overlay} from '../../src/ui/feedback.mjs'
import {playSession} from '../../src/ui/screens/play.mjs'
import {resolveSettings} from '../../src/data/settings.mjs'

test('a remapped detach chord changes help and wake input, with Ctrl+D and Cmd+D still available',async()=>{
  const status={reasons:['wake'],paused:true,speed:1}
  const settings=resolveSettings({game:{bindings:{detach:'shift+x',a:'d'}}})
  const game={first:{status,audio:{},picture:{}},settings,
    runner:{ready:{info:{snapshots:true}},now:()=>0,async request(type,data) {
      assert.equal(data.action,'detach')
      return {status,audio:{},sequence:1,result:'detach'}
    }}}
  for (const key of [{name:'x',shift:true},{name:'d',ctrl:true},{name:'d',meta:true}]) {
    const session=playSession(game,{pane:{source:'kitty'}})
    assert.match(session.picture().label,/Shift\+X \/ Ctrl\+D Detach/)
    assert.equal((await session.input({type:'key',key})).kind,'detach')
  }
})

test('hidden feedback uses a bounded sprite and never needs an extra row',()=>{
  const original=new Uint32Array(240*160).fill(0xffabcdef)
  const frame={width:240,height:160,pixels:original.slice()}
  overlay(frame,'Muted')
  assert.notDeepEqual(frame.pixels,original)
  assert.deepEqual(frame.pixels.slice(11*240),original.slice(11*240))
  assert.ok(frame.pixels.includes(0xffffbf6b))
  const menu=pauseMenu({title:'Homebrew',legacy:true})
  assert.equal(menu.handle({type:'ui',key:{name:'return'}}).kind,'resume')
  menu.handle({type:'ui',key:{name:'end'}})
  assert.match(layout(menu.model,{columns:80,rows:24}).plain.join(' '),/key repeat/)
})
