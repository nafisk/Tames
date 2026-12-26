import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture} from './fixtures/storage.mjs'
import {openView} from './host/controller.mjs'
import {layout,cellTools} from './ui/layout.mjs'
import {inputFocus} from './ui/focus.mjs'
import {paintScreen} from './ui/screen.mjs'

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
    assert.match(page.plain[page.selectedRow],/> 89 東京.*Resume/)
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
      assert.match(page.plain[page.selectedRow],/> .*Play/)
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
