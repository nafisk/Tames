import test from 'node:test'
import {directoryBrowser} from '../../src/data/library/directory.mjs'
import {directoryPicker} from '../../src/ui/screens/picker.mjs'
import {chooseMember,reviewSelections} from '../../src/ui/screens/import.mjs'
import {previewFiles} from '../../src/app/selection.mjs'
import {cancelSelection} from '../../src/data/library/selection.mjs'
import {menuShortcuts,xboxMenu} from '../../src/ui/menu.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {pathToFileURL} from 'node:url'
import {storageFixture,snapshot} from '../fixtures/storage.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {archive} from '../fixtures/archive.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {peekCatalog,previewCatalogV2,gameKey} from '../../src/data/library/catalog.mjs'
import {isManagedCopy} from '../../src/data/library/managed.mjs'
import {memoryPaint} from '../fixtures/presentation.mjs'
import {textField} from '../../src/ui/field.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import {readGba} from '../../src/systems/identity.mjs'

const registeredPicker = 'Windows registered Add and Find games'
// In the registered check only the sealed controller may load OpenTUI.
let candidateLibrary, candidatePages, launchPagesV2, libraryActions, libraryPages, picker, layout, menuPage, terminalInput
test.beforeEach(async t => {
  if (t.name === registeredPicker || libraryPages) return
  ;({layout,menuPage} = await import('../../src/ui/layouts/layout.mjs'))
  ;({terminalInput} = await import('../../src/terminal/input.mjs'))
  ;({candidateLibrary,candidatePages,launchPagesV2,libraryActions,libraryPages} = await import('../../src/app/library.mjs'))
  picker = libraryPages.picker
})

test('Esc aborts a pending member read and suppresses a stale folder result', async () => {
  const choices = ['one.gba','two.gba'].map((end,index) => ({index, name:'Long/'.repeat(18) + end}))
  let finish, active
  const updates = []
  const page = chooseMember({file:'Long.zip', choices,
    choose(index,signal) {
      active = signal
      return new Promise(resolve => { finish = resolve })
    },
    cancel:() => ({kind:'edit'}), changed:(_,next) => updates.push(next)})
  assert.match(page.model.description,/one\.gba$/)
  hit(page,'down')
  assert.match(page.model.description,/two\.gba$/)
  assert.equal(hit(page,'return').kind,'paint')
  assert.equal(active.aborted,false)
  assert.equal(esc(page).kind,'edit')
  assert.equal(active.aborted,true)
  finish({kind:'late'})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(updates,[])
})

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

function stepFailure(step, result) {
  const action = result?.kind ?? result?.screen ?? (result?.model?.mode ? 'screen:' + result.model.mode : String(result))
  const warning = result?.warning ?? result?.message ?? result?.model?.warning ?? result?.model?.description ?? 'none'
  return `${step} failed (action=${action}, warning=${warning})`
}

function replaceRom(path, bytes) {
  fs.writeFileSync(path, bytes)
  const later = (fs.statSync(path).mtimeMs + 2000) / 1000
  fs.utimesSync(path, later, later)
}

function assertCompactReason({model}, narrowRows) {
  const {label,reason} = model.items[model.selected]
  assert.equal(label,'Invalid.gba')
  assert.ok(reason)
  for (const [columns,rows] of [[28,narrowRows],[80,10]]) {
    const blocked = layout(model, {columns, rows: 7})
    assert.equal(blocked.accepts, false)
    assert.match(blocked.plain.join(' '), /Enlarge to continue/)
    const fitting = layout(model, {columns, rows})
    assert.equal(fitting.accepts, true)
    assert.ok(fitting.plain.join(' ').replace(/\s+/g, ' ').includes(reason))
  }
}

test('a compact review blocks seven-row panes and shows the full selected reason when it fits', async t => {
  const f = folder(t)
  f.write('Invalid.gba', Buffer.from('bad'))
  const invalidOnly = await hit(picker('add', f.options), 'return')
  assert.equal(invalidOnly.model.items.some(item => item.id === 'confirm'), false)
  hit(invalidOnly, 'down')
  assertCompactReason(invalidOnly,12)

  f.write('Valid.gba', testRom())
  const mixed = await hit(picker('add', f.options), 'return')
  assert.equal(mixed.model.items.some(item => item.id === 'confirm' && item.label === 'Add 1 game'), true)
  hit(mixed, 'down')
  hit(mixed, 'down')
  assertCompactReason(mixed,12)
  hit(mixed, 'up')
  assert.equal(mixed.model.items[mixed.model.selected].id, 'confirm')
  const outcome = await hit(mixed, 'return')
  assert.equal(outcome?.kind, 'library', stepFailure('legacy mixed confirm', outcome))
  assert.equal(outcome?.added, 1, stepFailure('legacy mixed confirm', outcome))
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

const esc = page => page.handle({type:'cancel'})
function paint(page,columns=80,rows=22) {
  const view = layout(page.model,{columns,rows})
  page.painted(view)
  return view
}

async function bulkPicker(t,options={},files={}) {
  const f = folder(t)
  const cwd = fs.realpathSync.native(f.cwd)
  fs.mkdirSync(join(cwd,'sub'))
  fs.mkdirSync(join(cwd,'Images'))
  for (const file of ['sub/plain.gba','Ignore.gb','Game.gba','Next.ZIP']) f.write(file,files[file] ?? '')
  const before = snapshot(f.root)
  const pages = candidatePages({settingsMenu:() => assert.fail(),...options})
  const page = pages.addGameScreen({...f.options,restore:{listing:true}})
  t.after(page.close)
  await page.ready
  return {page,cwd,unchanged:() => assert.deepEqual(snapshot(f.root),before)}
}

function checkPathField(page,title,subject) {
  assert.equal(page.owner,'field')
  assert.equal(page.pathField,true)
  assert.equal(page.model.warning,undefined)
  for (const [columns,rows] of [[36,10],[80,24],[132,40]]) {
    const view = paint(page,columns,rows)
    const top = view.plain.findIndex(line => line.trim() === title)
    assert.equal(view.accepts,true)
    assert.ok(top >= 0)
    assert.equal(view.lines[top][0].tone,'quiet')
    assert.equal(view.lines[top+1][0].tone,'title')
    assert.equal(view.plain[top+1].trim(),subject)
    assert.equal(view.plain[top+2],'')
    assert.match(view.plain[top+3].trim(),/^╭─+╮$/)
    assert.match(view.plain[top+4].trim(),/^│ \|Paste or drop a \.gba or \.zip +↵ │$/)
    assert.match(view.plain[top+5].trim(),/^╰─+╯$/)
    assert.equal(view.plain.filter(Boolean).length,5)
    assert.equal(view.palette.outline,'#C598FF')
  }
}

test('large menus keep the path outline connected in native cells',t => {
  const page = libraryPages.addGameScreen(folder(t).options)
  t.after(page.close)
  const view = menuPage({...page.model,menuSize:'large'},{columns:180,rows:52,protocol:'kitty'})
  const y = view.plain.findIndex(line => line.includes('↵'))
  assert.match(view.plain[y-1],/╭─+╮/)
  assert.match(view.plain[y+1],/╰─+╯/)
  assert.equal(view.plain[y].length,view.plain[y+1].length)
})

test('Locate shares one focused field, edits a narrow path and waits for a fresh submit',async t => {
  const f = folder(t)
  const entry = {label:'東京 Hill',game:{system:'gba',digest:'a'.repeat(64)}}
  const calls = []
  const regular = libraryActions({list:assert.fail,locate:(root,game,path,selected) => {
    calls.push({root,game,path,selected})
    return {status:'located'}
  }})
  const candidate = launchPagesV2({settingsMenu:assert.fail,inspectCore:assert.fail})
  for (const pages of [regular,candidate]) {
    const page = pages.findGame(entry,f.dir)
    t.after(page.close)
    checkPathField(page,'Locate game',entry.label)
    assert.equal(hit(page,'tab'),undefined)
    assert.equal(page.handle({type:'actions'}),undefined)
    const editor = page.handle({type:'search'})
    assert.equal(editor.screen,'editor')
    paste(editor,'東京'.repeat(40)+'/Game.gba')
    assert.equal(hit(editor,'return').kind,'end-edit')
    hit(page,'left')
    hit(page,'x')
    assert.match(paint(page,24,8).plain.join(' '),/gbx\|a +↵ │/)
    paste(page,'file://other.invalid/game.gba')
    assert.equal(page.model.warning,undefined)
    assert.equal(hit(page,'return').kind,'paint')
    assert.match(page.model.warning,/local file/)
    assert.equal(page.value,'file://other.invalid/game.gba')
    assert.equal(paint(page,80,24).lines.flat().filter(run=>run.tone==='error').length,1)
    hit(page,'backspace')
    assert.equal(page.model.warning,undefined)
    assert.deepEqual(esc(page),{kind:'library',system:'gba'})
  }
  const page = regular.findGame(entry,f.dir)
  t.after(page.close)
  const file = f.write('東京 Hill.gba')
  page.handle({type:'text',text:pathToFileURL(file).href+'\r\n'})
  assert.deepEqual(calls,[])
  assert.equal((await hit(page,'return')).selected,gameKey(entry.game))
  assert.deepEqual(calls,[{root:f.dir,game:entry.game,path:file,selected:entry}])
  assert.deepEqual(f.snapshot(),[])
})

test('regular Add handles one file and opens folder review only through Actions',async t => {
  const f = folder(t)
  const file = f.write('Town Hill.gba')
  const page = libraryPages.addGameScreen(f.options)
  t.after(page.close)
  checkPathField(page,'Add game','Game Boy Advance')
  paste(page,f.cwd)
  assert.equal((await hit(page,'return')).kind,'paint')
  assert.match(page.model.warning,/one game file/)
  paste(page,pathToFileURL(file).href)
  const confirm = await hit(page,'return')
  assert.equal(confirm.screen,'add-confirm')
  await esc(confirm)
  hit(page,'tab')
  assert.equal(page.pathField,false)
  hit(page,'end')
  const listing = libraryPages.addGameScreen({...f.options,...hit(page,'return')})
  assert.equal(listing.model.items[0].label,'Add this folder')
  assert.deepEqual(f.snapshot(),[])
})

test('Add starts with just a path, keeps invalid input editable and reviews one literal file',async t => {
  const f = folder(t)
  const file = f.write('Game One.gba')
  f.write('Bad.gba',Buffer.from('bad'))
  f.write("Pat's Game.gba")
  const page = candidatePages({settingsMenu:assert.fail}).addGameScreen(f.options)
  t.after(page.close)
  checkPathField(page,'Add game','Game Boy Advance')
  assert.equal(paint(page,13,6).accepts,false)
  for (const [input,problem] of [['"unfinished',/quotes/],['https://example.invalid',/local file/],
    ['"Game One.gba" "Bad.gba" ',/one file path/],
    [f.cwd,/one regular game file/],['cd .',/File not found/],['Missing.gba',/File not found/],
    ['Bad.gba',/valid header/]]) {
    paste(page,input)
    assert.equal((await hit(page,'return')).kind,'paint')
    assert.match(page.model.warning,problem)
    assert.equal(page.value,input)
    assert.equal(page.model.editable,true)
    assert.deepEqual(page.model.items,[])
  }
  paste(page,"'Pat'\\''s Game.gba' \r")
  const quoted = await hit(page,'return')
  assert.equal(quoted.model.title,"Pat's Game.gba")
  esc(quoted)
  paste(page,file)
  paste(page,'Game One.gba\nBad.gba')
  assert.equal(page.value,'')
  assert.equal(page.model.warning,undefined)
  assert.equal(hit(page,'return').kind,'paint')
  assert.match(page.model.warning,/one path/)
  for (const input of ['"'+file+'"', 'Game\\ One.gba ',pathToFileURL(file).href+' ']) {
    paste(page,input+'\r\n')
    assert.equal(page.handle({type:'ui',key:{name:'return'},repeated:true}),undefined)
    const checking = hit(page,'return')
    assert.equal(page.handle({type:'ui',key:{name:'tab',sequence:'\t'}}),undefined)
    const review = await checking
    assert.equal(review.model.title,'Game One.gba')
    assert.equal(esc(review).value,input)
  }
  assert.equal(esc(page).kind,'library')
  assert.deepEqual(f.snapshot(),[])
})

test('Add keeps ZIP choice separate from confirmation and bulk review',async t => {
  const f = folder(t)
  f.write('Bundle.zip',archive([{name:'one.gba',data:testRom()},{name:'two.gba',data:keypadRom()}]).bytes)
  const pages = candidatePages({settingsMenu:assert.fail})
  const page = pages.addGameScreen(f.options)
  t.after(page.close)
  paste(page,'Bundle.zip')
  const choose = await hit(page,'return')
  assert.deepEqual(choose.model.items.map(row=>row.label),['one.gba','two.gba'])
  hit(choose,'down')
  const review = await hit(choose,'return')
  assert.equal(review.model.member,'two.gba')
  assert.equal(review.handle({type:'ui',key:{name:'return'},repeated:true}),undefined)
  assert.equal(esc(review).value,'Bundle.zip')
  f.write('Bundle.zip',archive([{name:'one.gba',data:Buffer.alloc(testRom().length)},{name:'two.gba',data:keypadRom()}]).bytes)
  const again = await hit(page,'return')
  const invalid = await hit(again,'return')
  assert.equal(invalid.kind,'edit')
  assert.equal(invalid.value,'Bundle.zip')
  assert.match(invalid.warning,/valid header/)
  hit(page,'tab')
  hit(page,'end')
  const bulk = pages.addGameScreen({...f.options,...hit(page,'return')})
  t.after(bulk.close)
  await bulk.ready
  assert.equal(bulk.model.listing,true)
  assert.deepEqual(f.snapshot(),[])
})

test('Tab, slash and Esc preserve the draft before Esc clears or exits',async t => {
  const {page,unchanged} = await bulkPicker(t)
  hit(page,'home')
  paste(page,'draft')
  for (const key of ['tab','/','escape']) {
    hit(page,'down')
    assert.equal(page.model.listing,true)
    assert.ok(paint(page).plain.some(line => line.includes('▸')))
    if (key === 'escape') esc(page)
    else hit(page,key)
    assert.equal(page.model.listing,false)
    assert.equal(page.value,'draft')
  }
  assert.equal(esc(page).kind,'paint')
  assert.equal(page.value,'')
  assert.equal(esc(page).kind,'library')
  unchanged()
})

test('paste from files or Places replaces the draft and previews only the pasted game',async t => {
  const {page,cwd,unchanged} = await bulkPicker(t,{},{
    'Game.gba':testRom(), 'sub/plain.gba':keypadRom()
  })
  for (const source of ['files','places']) {
    paste(page,'Game.gba')
    if (source === 'files') {
      hit(page,'down')
      assert.match(paint(page).plain.join(' '),/▸ Game\.gba/)
    } else {
      hit(page,'up')
      assert.match(paint(page).plain.join(' '),/▸ Downloads/)
    }
    const path = '"' + join(cwd,'sub/plain.gba') + '"'
    assert.equal(paste(page,path+'\r\n').kind,'paint')
    assert.equal(page.value,path)
    assert.equal(page.model.listing,false)
    assert.equal(page.model.places,false)
    assert.deepEqual(page.model.items,[])
    for (const [columns,rows] of [[36,10],[80,24]]) {
      const prompt = paint(page,columns,rows).plain.join(' ')
      assert.match(prompt,/plain\.gba"\|/)
      assert.match(prompt,/Enter Preview/)
      assert.doesNotMatch(prompt,/Game\.gba|▸/)
    }
    const preview = await hit(page,'return')
    assert.equal(preview.model.title,'plain.gba')
    assert.equal(preview.model.mode,'confirm-game')
    assert.equal(esc(preview).value,path)
    unchanged()
    esc(page)
  }
})

test('invalid paste cannot submit a highlighted file, a place or a stale path',async t => {
  const {page,unchanged} = await bulkPicker(t)
  for (const [key,text] of [['down','Game.gba\nNext.ZIP'],['up','a\x1bb'],['down','x'.repeat(16385)]]) {
    paste(page,'Game.gba')
    hit(page,key)
    if (key === 'down') hit(page,'down')
    paste(page,text)
    assert.equal(page.model.listing,false)
    assert.equal(page.value,'')
    assert.match(page.model.warning,/one path/)
    assert.equal(hit(page,'return').kind,'paint')
    assert.equal(page.model.listing,true)
    hit(page,'/')
  }
  unchanged()
})

test('pasting cancels a pending file preview and ignores its late response',async t => {
  const late = Promise.withResolvers()
  let signal
  const f = folder(t)
  const page = candidatePages({settingsMenu:assert.fail,previewAdd:selection => {
    signal = selection.signal
    return late.promise
  }}).addGameScreen(f.options)
  t.after(page.close)
  paste(page,'Game.gba')
  const first = hit(page,'return')
  await Promise.resolve()
  paste(page,'sub/plain.gba')
  assert.equal(signal.aborted,true)
  late.resolve({kind:'error',message:'Old selection failed.'})
  assert.equal(await first,undefined)
  assert.equal(page.value,'sub/plain.gba')
  assert.equal(page.model.warning,undefined)
  assert.deepEqual(f.snapshot(),[])
})

test('only a deliberate file choice or I in the listing opens a one-level preview',async t => {
  const {page,cwd,unchanged} = await bulkPicker(t)
  paste(page,'cd Images')
  await hit(page,'return')
  assert.equal(page.model.directory,join(cwd,'Images'))
  assert.equal(page.value,'')
  assert.match(paint(page).plain.join(' '),/No \.gba or \.zip files here/)
  hit(page,'down')
  await hit(page,'return')
  assert.equal(page.model.directory,cwd)
  assert.equal(page.model.items[page.model.selected].label,'Images/')
  hit(page,'/')
  paste(page,'ls')
  await hit(page,'return')
  assert.match(paint(page).plain.join(' '),/Game\.gba/)
  hit(page,'down')
  hit(page,'down')
  hit(page,'up')
  assert.equal(page.model.selected,0)
  const review = await hit(page,'i')
  assert.equal(review.screen,'import')
  assert.deepEqual(review.model.items.slice(1).map(item => item.label),['Game.gba','Next.ZIP'])
  assert.equal((await esc(review)).cwd,cwd)
  hit(page,'down')
  hit(page,'down')
  const file = await hit(page,'return')
  assert.deepEqual(file.model.items.slice(1).map(item => item.label),['Next.ZIP'])
  unchanged()
})

test('Places opens Downloads on the first matching game, keeping the compact controls visible', async t => {
  const {cwd} = folder(t)
  const home = fs.realpathSync(cwd), downloads = join(home,'Downloads')
  fs.mkdirSync(downloads)
  for (let i=0;i<22;i++) fs.mkdirSync(join(downloads,'Folder '+i))
  fs.writeFileSync(join(downloads,'First.gba'),testRom())
  fs.writeFileSync(join(downloads,'Other.gb'),'')
  const extensions = ['.gba','.zip']
  const browser = directoryBrowser({cwd:home,home,extensions})
  const page = directoryPicker({browser,extensions,resolve:join,display:browser.display,preferred:true,
    review:choice => ({kind:'picked',path:choice.path})})
  t.after(page.close)
  await page.ready
  for (const [columns,rows] of [[36,10],[40,13],[200,56]]) {
    const prompt = paint(page,columns,rows).plain.join(' ')
    assert.match(prompt,/▸ First\.gba/)
  }
  paste(page,'draft')
  hit(page,'up')
  assert.match(paint(page,40,13).plain.join(' '),/▸ Downloads/)
  hit(page,'down')
  await hit(page,'return')
  assert.equal(page.model.warning,'Path not found.')
  esc(page)
  assert.equal(page.value,'draft')
  hit(page,'up')
  await hit(page,'return')
  const view = paint(page,40,13)
  assert.equal(page.model.directory,'~/Downloads')
  assert.ok(view.plain[view.selectedRow].includes('▸ First.gba'))
  assert.match(view.plain.join(' '),/Enter Preview · I Review folder/)
  assert.ok(!view.plain.join(' ').includes('Other.gb'))
  assert.equal((await hit(page,'return')).path,join(downloads,'First.gba'))
})

test('folder preview reads just the highlighted child and cancellation preserves the parent', async t => {
  const {page,cwd,unchanged} = await bulkPicker(t,{},{
    'Game.gba':testRom(), 'sub/plain.gba':keypadRom()
  })
  hit(page,'down')
  hit(page,'end')
  assert.equal(page.model.items[page.model.selected].label,'sub/')
  const child = await hit(page,'i')
  assert.equal(child.model.subtitle,join(cwd,'sub'))
  assert.deepEqual(child.model.items.map(item=>item.label),['Back to files','plain.gba','Add 1 game'])
  assert.equal(esc(child).cwd,cwd)
  assert.equal(page.model.directory,cwd)
  hit(page,'home')
  const parent = await hit(page,'i')
  assert.deepEqual(parent.model.items.filter(row=>row.id==='file').map(row=>row.label),['Game.gba','Next.ZIP'])
  esc(parent)
  unchanged()
})

function importFolder(t) {
  const f = folder(t)
  fs.chmodSync(f.dir,0o700)
  const pages = candidatePages({settingsMenu:()=>assert.fail()})
  async function open(restore) {
    const page = pages.addGameScreen({...f.options,restore})
    t.after(page.close)
    await page.ready
    return page
  }
  return {...f,open}
}

async function confirmImport(review) {
  const work = hit(review,'return')
  assert.equal(hit(review,'return'),work)
  const result = await work
  assert.equal(result?.kind,'library',stepFailure('confirm',result))
  assert.equal(result.added,1)
}

async function rejectChangedFile(review,file,root) {
  replaceRom(file,keypadRom())
  const result = await hit(review,'return')
  assert.equal(result?.kind,'edit',stepFailure('changed-file confirm',result))
  assert.match(result.warning,/Selection changed/)
  assert.deepEqual(previewCatalogV2(root).entries,[])
  const copies = join(root,'roms','gba')
  if (fs.existsSync(copies)) assert.deepEqual(fs.readdirSync(copies),[])
}

function controllerPress(focus) {
  focus.route({type:'focus',focused:true})
  let sequence = 0
  const sample = held => focus.gamepad({device:1,sequence:++sequence,held})
  sample([])
  return (page,button) => {
    focus.show(page?.owner ?? (page ? 'menu' : 'play'))
    focus.presented(focus.beginPaint())
    const [command] = sample([button])
    sample([])
    return page ? page.handle(command) : command
  }
}

test('controller Actions reaches Add, Find games, import, Play, Pause, an unnamed save and Resume',async t => {
  const f = importFolder(t)
  const home = process.env.HOME
  process.env.HOME = f.root
  t.after(() => { process.env.HOME = home })
  const downloads = join(f.root,'Downloads')
  fs.mkdirSync(join(downloads,'sub'),{recursive:true})
  fs.writeFileSync(join(downloads,'Hill.gba'),testRom())
  fs.writeFileSync(join(downloads,'sub','Deep.gba'),keypadRom())
  fs.writeFileSync(join(downloads,'Other.gb'),'')
  for (let i=0;i<100;i++) fs.writeFileSync(join(downloads,'Lake '+i+'.gba'),'')
  const library = () => candidateLibrary({root:f.dir,catalog:previewCatalogV2(f.dir),system:'gba',
    tagFor:row=>row.key,read:()=>({action:'Play'})})
  const focus = inputFocus({owner:'menu'})
  const press = controllerPress(focus)
  const empty = library()
  await press(empty,'west')
  assert.equal((await press(empty,'south')).kind,'add')
  empty.close()
  const files = await f.open()
  const model = {...files.model,menuSize:'large'}
  xboxMenu(files,model)
  const prompt = layout(model,{columns:80,rows:24}).plain.join(' ')
  assert.match(prompt,/Paste or drop a \.gba or \.zip/)
  assert.doesNotMatch(prompt,/Check|Actions|Enter path|Back/)
  const editor = press(files,'north')
  assert.equal(editor.screen,'editor')
  press(editor,'south')
  press(editor,'east')
  assert.equal(files.value,'')
  press(files,'west')
  assert.deepEqual(files.model.items.map(item=>item.label),['Find games · Downloads','Review folder'])
  await press(files,'south')
  assert.equal(files.model.total,101)
  assert.equal(files.model.items[0].label,'Hill.gba')
  assert.ok(files.model.items.length <= 25)
  const review = await press(files,'south')
  assert.equal(review.model.title,'Hill.gba')
  assert.equal(review.model.mode,'confirm-game')
  assert.deepEqual(f.snapshot(),[])
  assert.equal((await press(review,'south')).added,1)
  const games = library()
  await games.ready
  assert.equal((await press(games,'south')).kind,'play')
  games.close()

  focus.replace({owner:'play'})
  assert.equal(press(null,'leftStick').data.action,'menu')
  const pages = candidatePages({settingsMenu:assert.fail})
  const pause = pages.pauseMenu({focus,system:'gba',snapshots:true})
  for (let n=0;n<3;n++) press(pause,'down')
  assert.equal(press(pause,'south').kind,'slots')
  const writes = []
  const slots = await pages.slotsMenu({support:{enabled:true},slots(command) {
    if (command.action !== 'read') { writes.push(command); return {status:'committed'} }
    return {status:'ready',stamp:'s',revision:1,slots:[1,2,3,4].map(number=>({number,ref:null}))}
  }})
  const manual = press(slots,'right')
  const saved = await press(press(manual,'south'),'south')
  assert.deepEqual(writes,[{action:'save',number:1,name:'',revision:1,stamp:'s'}])
  assert.equal(press(saved,'east').kind,'pause')
  assert.equal(press(pages.pauseMenu({focus}),'south').kind,'resume')
  assert.equal(focus.resume().data.type,'resume')
})

test('one valid game has an explicit, uncluttered confirmation and remembers only a successful import',async t => {
  const f = importFolder(t)
  const file = f.write('First (USA).gba')
  async function preview() {
    const page = await f.open()
    hit(page,'tab')
    assert.equal(page.model.items[0].label,'Find games · Downloads')
    esc(page)
    paste(page,file)
    const review = await hit(page,'return')
    assert.equal(review?.model?.mode,'confirm-game',stepFailure('single import preview',review))
    return review
  }
  const confirm = await preview()
  const shortcuts = menuShortcuts('import',confirm.model)
  for (const [columns,rows] of [[36,10],[40,13],[200,56]]) {
    const view = layout({...confirm.model,shortcuts},{columns,rows,protocol:'kitty'})
    const text = view.plain.join(' ').replace(/\s+/g,' ')
    assert.equal(view.accepts,true)
    assert.match(text,/Game Boy Advance · My games/)
    assert.ok(text.includes('First (USA).gba'))
    assert.match(text,/Tames keeps a copy\. Your original stays in place\./)
    assert.match(text,/Enter Add game (?:· )?Esc Back/)
    assert.doesNotMatch(text,/Ready|duplicate|Back to files|▸|\/private\//)
    if (columns === 200) {
      const cart = view.art.cartGBA
      const title = view.plain.find(line=>line.includes('First (USA)'))
      assert.ok(cart.x+cart.width < title.indexOf('First (USA)'))
      assert.ok(view.lines[view.selectedRow].some(run=>run.tone === 'pill'))
    }
  }
  assert.equal(confirm.handle({type:'ui',key:{name:'return'},repeated:true}),undefined)
  const cancelled = esc(confirm)
  assert.equal(cancelled?.kind,'edit',stepFailure('single import cancel',cancelled))
  assert.deepEqual(f.snapshot(),[])

  await rejectChangedFile(await preview(),file,f.dir)
  replaceRom(file,testRom())
  await confirmImport(await preview())
  const next = await f.open()
  hit(next,'tab')
  assert.equal(next.model.items[0].label,'Find games · Last import')
  await hit(next,'return')
  assert.equal(next.model.subtitle,fs.realpathSync(f.cwd))
  const duplicate = await hit(next,'return')
  assert.equal(duplicate.model.items[0].label,'Show game')
  assert.equal(hit(duplicate,'return').selected,gameKey(previewCatalogV2(f.dir).entries[0].game))
  duplicate.close()
  assert.deepEqual(fs.readFileSync(file),testRom())
})

test('folder import explains skipped games and rechecks the selected files before copying',async t => {
  const f = importFolder(t)
  f.write('Invalid.gba',Buffer.from('bad'))
  const cwd = fs.realpathSync.native(f.cwd)
  async function review() {
    const page = await f.open({listing:true})
    return hit(page,'i')
  }
  async function cancel(count) {
    const page = await review()
    assert.deepEqual(page.counts,{new:count,duplicate:0,unsupported:0,skipped:1})
    assert.equal(page.model.items.find(item => item.id==='confirm')?.label,count ? 'Add 1 game' : undefined)
    hit(page,'down')
    assertCompactReason(page,13)
    assert.deepEqual(esc(page),{kind:'edit',system:'gba',cwd,value:'',restore:{listing:true,name:'Invalid.gba',top:0}})
    assert.deepEqual(f.snapshot(),[])
  }
  await cancel(0)
  const valid = f.write('Valid.gba')
  await cancel(1)
  const stale = await review()
  hit(stale,'end')
  await rejectChangedFile(stale,valid,f.dir)
  const ready = await review()
  hit(ready,'end')
  await confirmImport(ready)
  const catalog = previewCatalogV2(f.dir)
  assert.equal(catalog.entries.length, 1)
  assert.equal(catalog.entries[0].title, 'Valid')
  assert.equal(isManagedCopy(f.dir, catalog.entries[0].game, catalog.entries[0].path), true)
  assert.deepEqual(fs.readFileSync(valid), keypadRom())
})

test('10,000 rows send a small window and retain the selected row on paging and resize',async t => {
  const entries = Array.from({length:10000},(_,i) => ({name:'Title '+i+'.gba',directory:false}))
  const browser = {async start(){ return {kind:'listing',directory:'/',entries} },close(){}}
  const page = directoryPicker({browser,resolve:join,display:x=>x,extensions:['.gba']})
  t.after(page.close)
  await page.ready
  const initial = paint(page)
  const repeat = name => page.handle({type:'ui',key:{name},repeated:true})
  repeat('up')
  hit(page,'pageup')
  assert.equal(page.model.selected,0)
  hit(page,'up')
  assert.equal(page.model.listing,true)
  assert.equal(paint(page).selected,9999)
  repeat('down')
  hit(page,'pagedown')
  assert.equal(page.model.selected,9999)
  hit(page,'down')
  assert.equal(paint(page).selected,0)
  hit(page,'pagedown')
  assert.equal(page.model.selected,initial.count)
  hit(page,'end')
  for (const rows of [20,9,40]) {
    const result = paint(page,70,rows)
    assert.equal(result.selected,9999)
    assert.match(result.plain[result.selectedRow],/▸ Title 9999.gba/)
    assert.ok(page.model.items.length < 90)
  }
  hit(page,'home')
  assert.equal(paint(page).selected,0)
})

test('a late Tab reply cannot overwrite typing',async () => {
  const job = Promise.withResolvers()
  const browser = {
    async start(){ return {kind:'listing',directory:'/',entries:[]} },
    complete:() => job.promise, cancel(){}, close(){}
  }
  const page = directoryPicker({browser,resolve:join,display:x=>x,extensions:['.gba']})
  await page.ready
  hit(page,'/')
  hit(page,'p')
  const completion = hit(page,'tab')
  await Promise.resolve()
  hit(page,'a')
  job.resolve({kind:'completion',text:'plain.gba'})
  await completion
  assert.equal(page.value,'pa')
  page.close()
})

test('choose or explicitly skip an ambiguous archive in a folder without importing anything', async t => {
  const {page,cwd,unchanged} = await bulkPicker(t,{},{
    'Game.gba':testRom(),
    'Next.ZIP':archive([{name:'one.gba', data:testRom()},
      {name:'two.gba', data:keypadRom()}, {name:'other.gb'}]).bytes
  })
  const choose = await hit(page,'i')
  assert.deepEqual(choose.model.items.map(row => row.label),['one.gba','two.gba','Skip this archive'])
  hit(choose,'down')
  const review = await hit(choose,'return')
  assert.match(review.model.items[2].reason,/two\.gba/)
  assert.equal(review.model.items[2].action,'Ready')
  assert.equal(review.model.items.at(-1).id,'confirm')
  assert.equal(review.model.items.at(-1).label,'Add 2 games')
  assert.equal(esc(review).cwd,cwd)
  const skip = await hit(page,'i')
  hit(skip,'end')
  const skipped = await hit(skip,'return')
  assert.deepEqual(skipped.model.items.filter(row => row.id === 'file').map(row => row.action),['Ready','Skipped'])
  assert.equal(skipped.model.items.at(-1).label,'Add 1 game')
  assert.equal(esc(skipped).kind,'edit')
  hit(page,'down')
  const single = await hit(page,'return')
  assert.equal(single.model.items.length,2)
  assert.equal(esc(single).kind,'edit')
  unchanged()
})

test('previewFiles connects previewImports with explicit confirm, cancel, counts and library focus', async t => {
  const calls = []
  let cancelCount = 0
  let confirmCalls = 0
  let confirmResult
  const fakePreview = (root, rows) => {
    calls.push({root, rows})
    const items = rows.map(row => {
      if (!row.token) {
        return {...row, status:row.status ?? 'skipped', reason:row.reason ?? 'Skipped'}
      }
      if (row.label === 'Next.ZIP') {
        return {...row, status:'duplicate', reason:'Already in your library', title:'Two'}
      }
      return {...row, status:'new', reason:'Copy into Tames library', title:'Game'}
    })
    const counts = {new:0, duplicate:0, unsupported:0, skipped:0}
    for (const item of items) counts[item.status]++
    return {
      items,
      counts,
      cancel() { cancelCount++ },
      async confirm({signal} = {}) {
        confirmCalls++
        assert.ok(signal instanceof AbortSignal)
        assert.equal(signal.aborted,false)
        return confirmResult
      }
    }
  }
  const {page,cwd,unchanged} = await bulkPicker(t,{
    previewAdd:selection => previewFiles({...selection, preview:fakePreview})
  },{
    'Game.gba':testRom(),
    'Next.ZIP':archive([{name:'two.gba', data:keypadRom()}]).bytes
  })
  const first = await hit(page,'i')
  assert.equal(calls.length,1)
  assert.ok(calls[0].root.endsWith('/data'))
  assert.deepEqual(first.counts,{new:1, duplicate:1, unsupported:0, skipped:0})
  assert.deepEqual(first.model.items.map(item => [item.id, item.label, item.action]),[
    ['edit','Back to files',undefined],
    ['file','Game.gba','Ready'],
    ['file','Next.ZIP','Duplicate'],
    ['confirm','Add 1 game',undefined]
  ])
  assert.equal(first.model.items[2].reason,'two.gba · Already in your library')
  assert.equal(first.model.selected,0)
  assert.equal(menuShortcuts('import',first.model).full.some(p => p.key === 'Enter' && p.label === 'Back to files'),true)
  hit(first,'down')
  assert.equal(hit(first,'return'),undefined)
  assert.equal(menuShortcuts('import',first.model).full.some(p => p.key === 'Enter'),false)
  assert.equal(confirmCalls,0)
  assert.match(layout(first.model,{columns:64,rows:20}).plain.join(' '),/1 new · 1 duplicate · 0 unsupported · 0 skipped/)
  assert.equal(layout(first.model,{columns:12,rows:5}).accepts,false)
  assert.deepEqual(esc(first),{kind:'edit',system:'gba',cwd,value:'',restore:{listing:true,name:'Game.gba',top:0}})
  assert.equal(cancelCount,1)
  assert.equal(confirmCalls,0)
  first.close()
  assert.equal(cancelCount,1)

  const backByEnter = await hit(page,'i')
  assert.deepEqual(hit(backByEnter,'return'),{kind:'edit',system:'gba',cwd,value:'',restore:{listing:true,name:'Game.gba',top:0}})
  assert.equal(cancelCount,2)
  assert.equal(confirmCalls,0)

  const second = await hit(page,'i')
  hit(second,'end')
  assert.equal(menuShortcuts('import',second.model).full.some(p => p.key === 'Enter' && p.label === 'Add 1 game'),true)
  confirmResult = {status:'added', count:1, selected:'gba/abc123', failures:[]}
  const confirmed = hit(second,'return')
  assert.equal(hit(second,'return'),confirmed)
  assert.deepEqual(await confirmed,{
    kind:'library', system:'gba', added:1, selected:'gba/abc123', notice:'Game added'
  })
  assert.equal(confirmCalls,1)
  unchanged()
})

test('reviewSelections handles partial success, failures, abort during confirm and preview errors', async t => {
  const back = warning => ({kind:'edit', system:'gba', cwd:'/games', value:'dir', ...(warning && {warning})})
  const makePreview = (confirm, counts = {new:2, duplicate:0, unsupported:0, skipped:0}) => {
    let cancelled = 0
    return {
      get cancelled() { return cancelled },
      items:[
        {label:'A.gba', status:'new', reason:'Copy into Tames library', title:'A'},
        {label:'B.gba', status:'new', reason:'Copy into Tames library', title:'B'}
      ],
      counts,
      cancel() { cancelled++ },
      confirm
    }
  }

  const editions = makePreview(assert.fail)
  for (const [i, item] of editions.items.entries())
    item.label = 'The Adventures of a Very Long Named Explorer in the Mountains Edition ' + (i + 1) + '.gba'
  const review = reviewSelections({preview:editions, folder:true, system:'gba', back})
  const screen = layout(review.model,{columns:80,rows:24}).plain.join(' ')
  assert.match(screen,/Edition 1\.gba +Ready.*Edition 2\.gba +Ready/)
  esc(review)
  assert.equal(editions.cancelled,1)

  const partial = reviewSelections({
    preview:makePreview(async () => ({
      status:'added', count:1, selected:'gba/first',
      failures:[{label:'B.gba', reason:'Game is in use.'}]
    })),
    folder:true, directory:'/games', system:'gba', back
  })
  hit(partial,'end')
  assert.deepEqual(await hit(partial,'return'),{
    kind:'library', system:'gba', added:1, selected:'gba/first',
    notice:'Game added · B.gba · Game is in use.'
  })

  const batch = reviewSelections({
    preview:makePreview(async () => ({
      status:'failed',count:0,selected:null,
      failures:[{label:'One',reason:'Busy.'},{label:'Two',reason:'File changed.'}]
    })), folder:true, system:'gba', back
  })
  hit(batch,'end')
  const reasons = await hit(batch,'return')
  assert.equal(reasons.model.description,'Busy.')
  hit(reasons,'end')
  assert.equal(reasons.model.description,'File changed.')
  assert.equal(esc(reasons).kind,'edit')

  const failed = reviewSelections({
    preview:makePreview(async () => ({
      status:'failed', count:0, selected:null,
      failures:[{label:'A.gba', reason:'Library is busy.'}]
    }), {new:1, duplicate:0, unsupported:0, skipped:0}),
    folder:false, directory:'/games', system:'gba', back
  })
  hit(failed,'end')
  assert.deepEqual(await hit(failed,'return'),{
    kind:'edit', system:'gba', cwd:'/games', value:'dir', warning:'A.gba · Library is busy.'
  })

  const thrown = reviewSelections({
    preview:makePreview(async () => { throw Error('/private/secret') }),
    folder:true, directory:'/games', system:'gba', back
  })
  hit(thrown,'end')
  const thrownResult = await hit(thrown,'return')
  assert.equal(thrownResult.kind,'edit')
  assert.doesNotMatch(thrownResult.warning,/private|secret/)

  let finish, activeSignal
  const updates = []
  const livePreview = makePreview(({signal}) => {
    activeSignal = signal
    return new Promise(resolve => { finish = resolve })
  })
  const live = reviewSelections({
    preview:livePreview, folder:true, directory:'/games', system:'gba', back,
    changed:(_, next) => updates.push(next)
  })
  hit(live,'end')
  assert.deepEqual(hit(live,'return'),{kind:'paint'})
  assert.match(live.model.description,/Adding games/)
  assert.equal(activeSignal.aborted,false)
  assert.deepEqual(esc(live),{kind:'paint'})
  assert.equal(activeSignal.aborted,true)
  assert.match(live.model.description,/Cancelling/)
  assert.equal(livePreview.cancelled,0)
  finish({status:'cancelled', count:0, selected:null, failures:[]})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(updates,[{kind:'edit', system:'gba', cwd:'/games', value:'dir'}])

  let finishClosed, closedSignal
  const closedUpdates = []
  const closingLive = reviewSelections({
    preview:makePreview(({signal}) => {
      closedSignal = signal
      return new Promise(resolve => { finishClosed = resolve })
    }),
    folder:true, directory:'/games', system:'gba', back,
    changed:(_, next) => closedUpdates.push(next)
  })
  hit(closingLive,'end')
  assert.deepEqual(hit(closingLive,'return'),{kind:'paint'})
  closingLive.close()
  assert.equal(closedSignal.aborted,true)
  finishClosed({status:'added', count:1, selected:'gba/late', failures:[]})
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(closedUpdates,[])

  const duplicateOnly = makePreview(async () => assert.fail('never confirm'), {new:0, duplicate:1, unsupported:0, skipped:0})
  duplicateOnly.items = [{label:'Dup.gba', status:'duplicate', reason:'Already in your library', title:'Dup'}]
  const noAdd = reviewSelections({preview:duplicateOnly, folder:false, directory:'/games', system:'gba', back})
  assert.equal(noAdd.model.items.some(item => item.id === 'confirm'),false)
  noAdd.close()
  assert.equal(duplicateOnly.cancelled,1)

  const f = folder(t)
  const validPath = f.write('Valid.gba', testRom())
  const unsupportedPath = f.write('Old.gb', testRom())
  const unsupportedPage = await previewFiles({
    root:f.dir,path:unsupportedPath,directory:f.cwd,system:'gba',input:'Old.gb',folder:false
  })
  assert.equal(unsupportedPage.kind,'edit')
  assert.match(unsupportedPage.warning,/Choose a .gba/)
  assert.equal(unsupportedPage.value,'Old.gb')

  let captured
  const errorResult = await previewFiles({
    root:f.dir, path:validPath, directory:f.cwd, system:'gba', input:'Valid.gba', folder:false,
    preview(_, rows) {
      captured = rows[0].token
      throw Object.assign(Error('damaged'), {code:'ECATALOG'})
    }
  })
  assert.equal(errorResult.kind,'edit')
  assert.match(errorResult.warning,/Repair/)
  assert.equal(cancelSelection(captured),false)
})

test('Back restores the file window, a replacement paste wins, and a wrapped review always shows its actions',async t => {
  const f = folder(t)
  const pages = candidatePages({settingsMenu:() => assert.fail()})
  const prefix = 'a'.repeat(64)
  const files = Array.from({length:35},(_,i)=>f.write(prefix+'Edition '+i+'.gba'))
  const page = pages.addGameScreen({...f.options,restore:{listing:true}})
  t.after(page.close)
  await page.ready
  hit(page,'end')
  const {top} = paint(page,40,12)
  const review = await hit(page,'return')
  const small = layout(review.model,{columns:40,rows:12})
  assert.ok(small.accepts)
  assert.match(small.plain.join(' '),/34\.gba.*Enter Add game.*Esc Back/)
  assert.equal(layout(review.model,{columns:40,rows:6}).accepts,false)
  const again = pages.addGameScreen({...f.options,...esc(review)})
  t.after(again.close)
  await again.ready
  const view = paint(again,40,12)
  assert.equal(view.top,top)
  assert.match(view.plain[view.selectedRow],/34\.gba/)
  paste(again,files[0])
  const first = await hit(again,'return')
  const edit = pages.addGameScreen({...f.options,...esc(first)})
  t.after(edit.close)
  await edit.ready
  paste(edit,files[1])
  assert.equal(edit.value,files[1])
  const second = await hit(edit,'return')
  assert.equal(second.model.title,prefix+'Edition 1.gba')
  esc(second)
  assert.deepEqual(f.snapshot(),[])
})

function pickerFiles(base) {
  const downloads = join(base,'Downloads')
  fs.mkdirSync(join(downloads,'sub'),{recursive:true})
  fs.mkdirSync(join(base,'Games'))
  fs.writeFileSync(join(downloads,'sub','Deep.gba'),testRom())
  fs.writeFileSync(join(downloads,'Other.nes'),'')
  fs.writeFileSync(join(downloads,'Bad.gba'),'bad')
  const other = testRom()
  other[other.length - 1] ^= 1
  fs.writeFileSync(join(downloads,'Pack.ZIP'),archive([
    {name:'one.gba',data:other},{name:'two.gba',data:testRom()}
  ]).bytes)
  fs.writeFileSync(join(base,'Games','Forest Quest 森.gba'),testRom())
}

// Run the same journey in the Mac checkout and the sealed common-only PC
// stage. Only the build probe is simulated. File checks and commits are real.
async function checkAddAndFind(base,src) {
  const load = name => import(new URL(name,src))
  const {runApplication} = await load('app/application.mjs')
  const {candidatePages} = await load('app/library.mjs')
  const {previewFiles} = await load('app/selection.mjs')
  const {terminalInput} = await load('terminal/input.mjs')
  const {createRegistry} = await load('systems/registry.mjs')
  const {gba} = await load('systems/profile.mjs')
  const {candidateBuild} = await load('systems/mgba/compat.mjs')
  const {nes,nesBuild} = await load('systems/nes.mjs')
  const {peekCatalogV2} = await load('data/library/catalog.mjs')
  const systems = createRegistry([
    {profile:gba,factory:'fixture',bridge:null,builds:[candidateBuild]},
    {profile:nes,factory:'other',bridge:null,builds:[nesBuild]}
  ])
  const windows = process.platform === 'win32'
  const title = 'Forest Quest 森.gba'
  const root = join(base,'store'), file = join(base,'Games',title)
  const quoted = '"'+file+'"'
  if (windows) {
    const {directoryBrowser} = await load('data/library/directory.mjs')
    const recent = join(base,'dOwnLOADs')
    const browser = directoryBrowser({extensions:['.gba'],recent})
    assert.deepEqual(browser.gameFolders,[{name:'Downloads',path:join(base,'Downloads')}])
    assert.equal((await browser.inspect(recent)).directory,join(base,'Downloads'))
    assert.equal((await browser.inspect(join(base,'Games'))).kind,'error')
    assert.equal((await browser.open(join(base,'Downloads'))).kind,'error')
    assert.equal((await browser.start()).kind,'error')
    browser.close()
  }
  let checks = 0, commits = 0
  const pages = candidatePages({systems,settingsMenu:assert.fail,previewAdd(selection) {
    checks++
    return previewFiles({...selection,preview:(dir,rows,config) => selection.preview(dir,rows,
      {...config,inspect() { commits++; return {status:'ready'} }})})
  }})
  const open = (system = 'gba') => pages.addGameScreen({root,system})
  const add = open()
  const locate = pages.findGame({game:gba.identify(fs.readFileSync(file)),label:'Forest Quest'},root)
  const closed = Promise.withResolvers(), turn = () => new Promise(resolve => setImmediate(resolve))
  let change, send, report
  const run = runApplication({kind:'home'},{root,scripted:true,
    resolve(_,options) { change = options.changed; return add },
    pages:{openMenu:assert.fail},
    openSession({onInput,literalText,pane}) {
      const raw = terminalInput(onInput,{literalText})
      send = text => raw.push(Buffer.from(text))
      report = () => pane.report({epoch:1,source:'kitty',state:{columns:80,rows:24}})
      return {closed:closed.promise,measured:Promise.resolve().then(report),force:closed.resolve,
        view:{request:(_,message) => memoryPaint(message)}}
    }})
  const focus = async () => { send('\x1b[I'); report(); await turn() }
  try {
    await turn()
    if (windows) add.handle({type:'text',text:'old draft'})
    send('\x1b[O'+quoted.slice(0,2))
    send(quoted.slice(2)+'\r\n')
    assert.equal(add.value,windows ? 'old draft' : '')
    await focus()
    assert.equal(add.value,quoted)
    send('\x1b[O'+quoted+'x'.repeat(17000))
    await focus()
    assert.equal(add.value,quoted)
    assert.equal(checks,0)
    const review = await add.handle({type:'ui',key:{name:'return'}})
    assert.equal(review.model.mode,'confirm-game')
    assert.equal(review.handle({type:'cancel'}).value,quoted)
    send('\x1b[O\x1b[200~'+quoted+'\x1b[201~\r')
    change(add,locate)
    await turn()
    await focus()
    assert.equal(add.pathField,false)
    assert.equal(locate.value,'')
    assert.equal(locate.pathField,true)
    assert.equal(checks,1)
  } finally {
    closed.resolve({clean:true})
    await run
  }

  const press = controllerPress(inputFocus({owner:'field'}))
  const labels = page => page.model.items.map(item => item.label)
  const downloads = windows ? ['Find games · Downloads'] : ['Find games · Downloads','Review folder']
  const page = windows ? pages.addGameScreen({root,system:'gba',restore:{listing:true}}) : open()
  press(page,'west')
  assert.deepEqual(labels(page),downloads)
  await press(page,'south')
  assert.deepEqual(labels(page),['Bad.gba','Pack.ZIP'])
  press(page,'down')
  const members = await press(page,'south')
  assert.deepEqual(labels(members),['one.gba','two.gba'])
  press(members,'down')
  const chosen = await press(members,'south')
  assert.equal(chosen.model.member,'two.gba')
  assert.equal(press(chosen,'east').kind,'edit')
  press(page,'west')
  await press(page,'south')
  await press(page,'south')
  assert.equal(page.value,join(base,'Downloads','Bad.gba'))
  assert.ok(page.model.warning && page.model.editable)
  page.handle({type:'paste',text:pathToFileURL(windows ? join(base,'gAMES',title) : file).href})
  assert.equal(page.model.warning,undefined)
  assert.equal(checks,3)
  const review = await press(page,'south')
  assert.equal(review.model.mode,'confirm-game')
  assert.equal(review.handle({type:'ui',key:{name:'return'},repeated:true}),undefined)
  assert.equal(commits,0)
  assert.equal(fs.existsSync(root),false)
  const work = press(review,'south')
  assert.equal(press(review,'south'),work)
  const result = await work
  assert.equal(result.added,1,JSON.stringify(result))
  assert.equal(commits,1)
  const {entries} = peekCatalogV2(root,{registry:systems})
  assert.equal(entries.length,1)
  assert.deepEqual(fs.readFileSync(entries[0].path),fs.readFileSync(file))
  const next = open(), other = open('nes')
  press(other,'west')
  assert.deepEqual(labels(other),downloads)
  press(next,'west')
  assert.deepEqual(labels(next),['Find games · Last import',...downloads])
  await press(next,'south')
  assert.deepEqual(labels(next),[title])
  if (windows) assert.equal(next.model.subtitle,join(base,'Games'))
  press(next,'east')
  fs.renameSync(join(base,'Games'),join(base,'Moved'))
  press(next,'west')
  await press(next,'south')
  assert.ok(next.model.editable && next.model.warning)
  for (const screen of [page,next,other]) screen.close()
}

if (process.platform !== 'win32') test('Add drops stay on the same field and Find games shares review',async t => {
  const base = fs.realpathSync.native(storageFixture(t).root)
  const previous = process.env.HOME
  process.env.HOME = base
  t.after(() => { process.env.HOME = previous })
  pickerFiles(base)
  await checkAddAndFind(base,new URL('../../src/',import.meta.url))
})

if (process.platform === 'win32') test(registeredPicker,async () => {
  const {execFileSync} = await import('node:child_process')
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {checksum} = await import('../../src/contracts/records.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  assert.equal(process.env.Core,'common')
  const pin = stageWindows(stage,process.env,process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  pickerFiles(cwd)
  fs.writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import {homedir} from 'node:os'
    import {join} from 'node:path'
    import {pathToFileURL} from 'node:url'
    import {inputFocus} from './src/ui/controls/focus.mjs'
    await import('./src/systems/windows.mjs')
    const base = join(import.meta.dirname,'inputs')
    process.env.USERPROFILE = base
    assert.equal(homedir(),base)
    ${memoryPaint}
    ${controllerPress}
    ${checkAddAndFind}
    await checkAddAndFind(base,new URL('./src/',import.meta.url))
    console.log('Windows picker passed')
  `)
  const files = {}
  for (const name of fs.readdirSync(stage,{recursive:true})) {
    const id = name.replaceAll('\\','/')
    if (id !== 'tames.exe' && !/^(inputs|images)\//.test(id) && fs.statSync(join(stage,name)).isFile())
      files[id] = checksum(fs.readFileSync(join(stage,name)))
  }
  assert.equal(files['registration.json'],pin)
  fs.writeFileSync(join(cwd,'bootstrap.h'),bootstrapHeader(files),{flag:'wx'})
  execFileSync(join(bin,'gcc.exe'),launcherFlags,{cwd,timeout:30000,
    env:{...env,PATH:bin+';'+env.PATH,TMP:cwd,TEMP:cwd}})
  fs.copyFileSync(join(cwd,'tames.exe'),exe)
  assert.match(execFileSync(exe,[],{cwd,env,encoding:'utf8',timeout:30000,stdio:'pipe'}),/Windows picker passed/)
})
