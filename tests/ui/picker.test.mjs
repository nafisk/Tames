import test from 'node:test'
import {libraryPages} from '../../src/app/library.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {storageFixture,snapshot} from '../fixtures/storage.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {peekCatalog,gameKey} from '../../src/data/library/catalog.mjs'
import {isManagedCopy} from '../../src/data/library/managed.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {textField} from '../../src/ui/field.mjs'
import {terminalInput} from '../../src/terminal/input.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {readGba} from '../../src/systems/identity.mjs'

const {picker} = libraryPages

const hit = (screen,name,options={}) => screen.handle({type:'ui',key:{name,...options}})
const paste = (screen,text) => screen.handle({type:'paste',text})
function folder(t) {
  const f = storageFixture(t)
  const cwd = join(f.root,'My games')
  fs.mkdirSync(cwd)
  const write = (file,bytes=testRom()) => {
    const path = join(cwd,file)
    fs.writeFileSync(path,bytes)
    return path
  }
  return {...f,cwd,write,options:{root:f.dir,cwd}}
}

test('bracketed paste and quoted paths reach only the selected Open game action', async t => {
  const f=folder(t)
  const path=f.write('-Town $(touch nope) ; & .gba')
  const opened=[]
  const page=picker('open',{...f.options,async launch(request) {
    opened.push(request)
    return {screen:'game'}
  }})
  const focus=inputFocus({owner:page.owner,resolve:()=>assert.fail('unexpected key')})
  focus.presented(focus.status().epoch)
  const input=terminalInput(event=>page.handle(focus.route(event,0)))
  input.push(Buffer.from('\x1b[200~"'+path+'"\x1b[201~'))
  assert.equal(page.value,'"'+path+'"')
  assert.deepEqual(opened,[])
  assert.equal((await hit(page,'return')).screen,'game')
  assert.deepEqual(opened,[{kind:'open',path,flags:{}}])
  assert.equal(fs.existsSync(join(f.cwd,'nope')),false)
  assert.deepEqual(f.snapshot(),[])
})

test('invalid paths stay editable and never publish a target or a setting',async t=>{
  const f=folder(t)
  const page=picker('open',f.options)
  paste(page,'"unfinished')
  await hit(page,'return')
  assert.match(page.model.warning,/quotes/)
  hit(page,'u',{ctrl:true})
  paste(page,'missing.gba')
  await hit(page,'return')
  assert.match(page.model.warning,/readable/)
  assert.equal(page.value,'missing.gba')
  hit(page,'backspace')
  assert.equal(page.value,'missing.gb')
  assert.equal(page.model.warning,undefined)
  paste(page,'\r; D\nquit')
  assert.equal(page.value,'missing.gb')
  assert.ok(page.model.warning)
  assert.deepEqual(page.handle({type:'cancel'}),{kind:'home'})
  assert.deepEqual(f.snapshot(),[])
})

test('review reports counts and reasons, cancels and rechecks changed files before one explicit merge',async t=>{
  const f=folder(t)
  const a=f.write('A.gba'), b=f.write('B.gba')
  f.write('Old.gb')
  f.write('Broken.gba',Buffer.from('broken'))
  fs.mkdirSync(join(f.cwd,'nested'))
  const page=picker('add',{...f.options,launch:()=>assert.fail('never play an import')})
  const path='"'+f.cwd+'"'
  paste(page,path)
  const before=snapshot(f.cwd)
  const preview=await hit(page,'return')
  assert.deepEqual(preview.counts,{new:1,duplicate:1,unsupported:1,skipped:2})
  assert.ok(preview.model.items.some(item=>item.reason==='Nested folder'))
  assert.ok(preview.model.items.some(item=>item.reason==='Same contents in this selection'))
  assert.deepEqual(await preview.handle({type:'cancel'}),{kind:'edit',value:path,system:'gba'})
  assert.deepEqual(snapshot(f.cwd),before)
  assert.deepEqual(f.snapshot(),[])
  const original=await hit(page,'return')
  fs.writeFileSync(b,keypadRom())
  f.write('Later.gba')
  hit(original,'down')
  const changed=await hit(original,'return')
  assert.equal(changed.changed,true)
  assert.equal(changed.counts.new,2)
  assert.equal(changed.counts.duplicate,0)
  assert.match(changed.model.warning,/changed/)
  assert.equal(layout(changed.model,{columns:12,rows:5}).accepts,false)
  assert.match(layout(changed.model,{columns:64,rows:20}).plain.join(' '),/2 new · 0 duplicate/)
  assert.equal(peekCatalog(f.dir).entries.length,0)
  hit(changed,'down')
  const pending=hit(changed,'return')
  assert.equal(pending,hit(changed,'return'))
  const result=await pending
  const catalog=peekCatalog(f.dir)
  assert.deepEqual(result,{kind:'library',system:'gba',added:2,selected:gameKey(readGba(a).identity),notice:'Game added'})
  assert.equal(catalog.target,null)
  assert.equal(catalog.views.library.selected,result.selected)
  assert.ok(catalog.entries.every(item=>isManagedCopy(f.dir,item.game,item.path)))
  assert.deepEqual(catalog.entries.map(item=>item.title),['A','B'])
  assert.equal(fs.existsSync(join(f.dir,'games')),false)
})

test('browsing keeps literal folder names and never imports a duplicate a second time',async t=>{
  const f=folder(t)
  const path=f.write('A\\ B.gba')
  const page=picker('add',f.options)
  hit(page,'down')
  hit(page,'down')
  const preview=await hit(page,'return')
  hit(preview,'down')
  await hit(preview,'return')
  assert.ok(isManagedCopy(f.dir,peekCatalog(f.dir).entries[0].game,peekCatalog(f.dir).entries[0].path))
  assert.equal(peekCatalog(f.dir).entries[0].title,'A\\ B')
  const next=picker('add',f.options)
  const duplicate=await hit(next,'return')
  assert.deepEqual(duplicate.counts,{new:0,duplicate:1,unsupported:0,skipped:0})
  assert.ok(!duplicate.model.items.some(item=>item.id==='confirm'))
})

test('edit by grapheme and keep the insertion point visible on a long path',()=>{
  const field=textField('東京'.repeat(40)+'e\u0301x')
  hit(field,'left')
  hit(field,'backspace')
  hit(field,'right')
  assert.ok(field.value.endsWith('京x'))
  const page=layout({title:'Path',field:field.cursor,items:[{label:'Open'}]},{columns:24,rows:10})
  assert.match(page.plain.join('\n'),/….*東京x\|/)
})

test('a listed path is still literal after failure, editing and returning from preview',async t=>{
  const f=folder(t)
  const path=f.write('A\\ B.gba')
  const attempts=[]
  const page=picker('open',{...f.options,launch:({path})=>{
    attempts.push(path)
    return {screen:'open',message:'retry'}
  }})
  hit(page,'down')
  await hit(page,'return')
  await hit(page,'return')
  assert.deepEqual(attempts,[path,path])
  const add=picker('add',f.options)
  hit(add,'down')
  hit(add,'down')
  const review=await hit(add,'return')
  const back=await review.handle({type:'cancel'})
  const retry=picker('add',{...f.options,value:back.value})
  assert.equal((await hit(retry,'return')).counts.new,1)
})

test('a compact review either shows the full selected reason or blocks confirmation',async t=>{
  const f=folder(t)
  f.write('Invalid.gba',Buffer.from('bad'))
  const page=await hit(picker('add',f.options),'return')
  hit(page,'down')
  const reason=page.model.items[1].reason
  for (const columns of [28,80]) {
    const result=layout(page.model,{columns,rows:7})
    if (result.accepts) assert.ok(result.plain.join(' ').replace(/\s+/g,' ').includes(reason))
  }
})

test('an unreadable child retains the working directory and sibling choices',async t=>{
  const f=folder(t)
  const child=join(f.cwd,'Locked')
  fs.mkdirSync(child)
  f.write('Sibling.gba')
  const page=picker('open',f.options)
  const items=page.model.items
  hit(page,'down')
  fs.chmodSync(child,0)
  try {
    await hit(page,'return')
    assert.match(page.model.warning,/Cannot list/)
    assert.deepEqual(page.model.items,items)
    hit(page,'down')
    assert.equal(page.model.items[page.model.selected].label,'Sibling.gba')
    const blocked=picker('open',{...f.options,cwd:child})
    assert.equal(blocked.model.items[0].label,'..')
    await hit(blocked,'return')
    assert.equal(blocked.model.subtitle,f.cwd)
  } finally { fs.chmodSync(child,0o700) }
})

test('a legacy field preserves quick duplicate letters without repeating confirmation',t=>{
  const f=folder(t)
  const page=picker('open',f.options)
  const focus=inputFocus({source:'legacy',owner:'field',resolve:()=>{}})
  focus.presented(focus.status().epoch)
  let at=0
  const send=name=>focus.route({type:'key',key:{name}},at+=20)
  for (const letter of '/tmp/book.gba') page.handle(send(letter))
  assert.equal(page.value,'/tmp/book.gba')
  page.handle(send('backspace'))
  page.handle(send('backspace'))
  assert.equal(page.value,'/tmp/book.g')
  assert.equal(send('return').type,'ui')
  assert.equal(send('return'),undefined)
  focus.push('confirm')
  focus.presented(focus.status().epoch)
  assert.equal(send('return'),undefined)
})
