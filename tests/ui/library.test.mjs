import test from 'node:test'
import assert from 'node:assert/strict'
import {existsSync, readFileSync, unlinkSync, writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {crc32} from 'node:zlib'
import {candidateLibrary,launchPagesV2} from '../../src/app/library.mjs'
import {navigation,recoveryMenu} from '../../src/app/routes.mjs'
import {candidateRecovery} from '../../src/app/recovery.mjs'
import {previewImports} from '../../src/app/reconcile.mjs'
import {peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {inspectSelection} from '../../src/data/library/selection.mjs'
import {previewReaderV2,verifiedProgress} from '../../src/data/preview.mjs'
import {prepareGenerationV2} from '../../src/data/storage/generation.mjs'
import {readBackup} from '../../src/data/storage/portable.mjs'
import {openCurrentWriter} from '../../src/data/upgrade/replay.mjs'
import {checkpointIndex} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {recoveryFailure} from '../../src/data/storage/recovery.mjs'
import {emptyIndexV2,indexV2Codec} from '../../src/data/storage/schema.mjs'
import {createRegistry,v2Registry} from '../../src/systems/registry.mjs'
import {savedMoment} from '../fixtures/records.mjs'
import {systemProfile} from '../../src/systems/profile.mjs'
import {candidateRecoveryMenu} from '../../src/ui/screens/recovery.mjs'
import {pathField} from '../../src/ui/decision.mjs'
import {simulated,testRegistry} from '../fixtures/console.mjs'
import {emptyCatalogV2, libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {layout} from '../../src/ui/layouts/layout.mjs'
import {imageBox} from '../../src/terminal/view/illustrations.mjs'
import {snapshot, storageFixture} from '../fixtures/storage.mjs'

const press = (page,name) => page.handle({type:'ui',key:{name}})
const game = {system:'gba',digest:'a'.repeat(64)}
const frame = {width:240,height:160,capturedAt:Date.UTC(2026,5,4,13,45),activeMs:64400}
const resume = {action:'Resume',frame,ref:{id:'verified'},revision:11}
function library(options = {}, titles = ['Map']) {
  const catalog = emptyCatalogV2()
  catalog.entries = titles.map((title,i) => libraryEntryV2({...game,digest:i.toString(16).padStart(64,'a')},
    '/path/'+i+'.gba',1,{ordinal:i+1,title}))
  return candidateLibrary({catalog,system:'gba',tagFor:row => row.key,rememberView() {}, ...options})
}

test('one verified action drives the row, footer and dispatch at minimum size', async () => {
  for (const [preview,label,verb,kind] of [
    [{action:'Unavailable'},'Unavailable','Details','paint'],
    [{action:'Busy'},'Busy','Retry','paint'],
    [{action:'Locate'},'Locate','Locate','locate'],
    [{action:'Recover'},'Recover','Recover','recovery'],
    [{action:'Adopt save'},'Adopt save','Adopt save','recovery'],
    [resume,'Resume','Resume','play'],
    [{action:'Saves',slots:[{},null,{},null]},'Saves (2)','Open','paint'],
    [{action:'Play'},'Play','Play','play'],
    [{action:'Resume'},'Recover','Recover','recovery'],
    [{action:'unknown'},'Recover','Recover','recovery']
  ]) {
    const page = library({read:() => preview})
    await page.ready
    assert.equal(page.model.items[0].action,label)
    const screen = layout(page.model,{columns:64,rows:20})
    assert.ok(screen.plain[screen.selectedRow].includes(label))
    assert.ok(screen.plain.some(line => line.includes('Enter '+verb+' · ')))
    const intent = await press(page,'return')
    assert.equal(intent.kind,kind)
    if (verb === 'Open') assert.equal(page.model.items[page.model.selected].target,1)
    if (kind === 'play') assert.equal(intent.id,page.selected.replace('/',':'))
    if (preview === resume) {
      assert.equal(intent.ref,preview.ref)
      assert.equal(intent.revision,11)
    }
    page.close()
  }
})

test('a populated library keeps Play or Resume and Actions visible', async () => {
  for (const preview of [resume,{action:'Play'}]) {
    const page = library({read:() => preview})
    await page.ready
    for (const [columns,rows] of [[41,14],[64,20],[80,24]]) {
      const text = layout(page.model,{columns,rows}).plain.join(' ')
      assert.match(text,/Enter (Play|Resume).*Tab Actions.*Esc Back/)
      if (columns === 80) assert.match(text,/Tab Actions.*\/ Search/)
    }
    page.close()
  }
})

test('a late selection, changed revision or closed page cannot repaint or launch', async () => {
  const reads = []
  let revision = 1, paints = 0
  const page = library({tagFor:() => revision, changed:() => paints++,
    read(row,tag,signal) {
      const next = Promise.withResolvers()
      reads.push({...next,row,tag,signal})
      return next.promise
    }},Array.from({length:1000},(_,i) => 'Map '+i))
  assert.equal(reads.length,1)
  assert.equal(page.model.items[0].action,'Checking…')
  assert.ok(!page.model.footer.some(item => item.key === 'Enter'))
  assert.equal(await press(page,'return'),undefined)
  const first = page.ready
  await press(page,'down')
  assert.ok(reads[0].signal.aborted)
  reads[0].resolve(resume)
  await first
  assert.equal(paints,0)
  assert.equal(page.model.aside.art,'cartGBA')
  assert.equal(page.model.aside.frame,undefined)
  revision++
  reads[1].resolve(resume)
  await Promise.resolve()
  assert.equal(reads[2].tag,2)
  reads[2].resolve({action:'Play'})
  await page.ready
  assert.equal(page.model.aside.art,'cartGBA')
  revision++
  assert.equal((await press(page,'return')).kind,'paint')
  assert.equal(page.model.aside.art,'cartGBA')
  assert.equal(page.model.aside.frame,undefined)
  assert.equal(reads.length,4)
  page.close()
  assert.ok(reads[3].signal.aborted)
  reads[3].resolve(resume)
  await page.ready
  assert.equal(paints,1)
})

test('keep graphemes, title suffix and a measured preview with both times', async () => {
  const title = 'North '+'🌲'.repeat(90)+' South'
  const capturedAt = new Date(2026,5,4,20,41).getTime()
  const localResume = {...resume,frame:{...frame,capturedAt}}
  const page = library({read:() => localResume,clock:() => new Date(2026,5,4,21,0).getTime()},[title])
  await page.ready
  for (const [columns, rows] of [[64,20],[96,22],[136,42]]) {
    const screen = layout(page.model,{columns,rows})
    const line = screen.plain[screen.selectedRow]
    assert.match(line,/North .*….*South +Resume ›/u)
    assert.doesNotMatch(line,/�/u)
    assert.match(screen.plain[screen.selectedRow + 1],/Auto · Today 8:41 PM/)
    if (columns === 64) assert.equal(screen.art,undefined)
    else {
      assert.match(screen.plain.join('\n'),/Saved Today 8:41 PM[\s\S]*Played 00:01:04/)
      const pane = {columns,rows,pixels:{width:columns*9,height:rows*18}}
      const {size} = imageBox(localResume.frame,screen.art.frame,pane)
      assert.equal(size.width / size.height,1.5)
    }
  }
  const dup = library({read:() => localResume},[title,title])
  await dup.ready
  const screen = layout(dup.model,{columns:64,rows:20})
  assert.match(screen.plain[screen.selectedRow],/…a+0 +Resume ›/)
  assert.match(screen.plain.join('\n'),/…a+1/)
  await press(page,'/')
  assert.equal((await press(page,'return')).kind,'play')
  const empty = library({},[])
  assert.match(layout(empty.model,{columns:64,rows:20}).plain.join('\n'),/\.gba file\.[\s\S]*Add game/)
  assert.deepEqual(await press(empty,'return'),{kind:'add',system:'gba'})
})

test('the candidate worker inspects only the selected ROM and never writes to player data', async t => {
  const {root,dir} = storageFixture(t)
  const path = join(root,'Map.gba')
  writeFileSync(path,testRom())
  const identity = readGba(path).identity
  const catalog = emptyCatalogV2()
  catalog.entries = [libraryEntryV2(identity,path,1,{ordinal:1})]
  const open = () => candidateLibrary({catalog,root:dir,system:'gba'})
  async function check(page,action) {
    const before = snapshot(dir)
    await page.ready
    assert.equal(page.model.items[0].action,action)
    assert.deepEqual(snapshot(dir),before)
  }
  const page = open()
  await check(page,'Play')
  const held = lockGame(identity,dir)
  try {
    await check(open(),'Busy')
    assert.equal((await press(page,'return')).kind,'paint')
    await check(page,'Busy')
  } finally { held.close() }
  writeFileSync(path,'changed')
  await press(page,'return')
  await check(page,'Locate')
})

const slot = n => ({ref:{id:'manual'+n},name:'Map '+n,capturedAt:frame.capturedAt,locked:n === 1})
const saved = {...resume,slots:[slot(1),slot(2),{...slot(3),damaged:true},slot(4)],
  undo:slot(5),preReset:slot(6)}
const cancel = page => page.handle({type:'cancel'})
function draw(page, size = {columns:64,rows:20}) {
  const screen = layout(page.model,size)
  assert.ok(screen.accepts)
  page.painted({...screen,visible:true})
  return screen.plain.join('\n')
}

test('inline Resume and four manual positions stay separate from rolling autosaves, undo and restart',async () => {
  const autoAt = new Date(2026,5,4,20,41).getTime()
  const manualAt = new Date(2026,5,4,20,32).getTime()
  const autoFrame = {...frame,capturedAt:autoAt}
  const manual = {...frame,capturedAt:manualAt,activeMs:42000}
  const page = library({
    clock:() => new Date(2026,5,4,21,0).getTime(),
    read:() => ({...saved,frame:autoFrame,autosaves:[slot(7),slot(8)],thumbnails:{1:manual}})
  },['Map','Ship'])
  await page.ready
  const collapsed = draw(page)
  assert.match(collapsed,/→ Saves/)
  assert.match(collapsed,/Map\s+Resume ›/)
  assert.match(collapsed,/Auto · Today 8:41 PM/)
  assert.equal((await press(page,'return')).ref,saved.ref)
  await press(page,'right')
  const expanded = draw(page)
  assert.match(expanded,/← Close/)
  assert.match(expanded,/Map\s+Resume ↓/)
  assert.match(expanded,/Auto · Today 8:41 PM/)
  assert.match(expanded,/\|[\s\S]*Slot 1 \(locked\)/)
  assert.match(expanded,/\|[\s\S]*Backups & reset\s+Review/)
  assert.doesNotMatch(expanded,/Automatic\s+Resume/)
  assert.deepEqual(page.model.items.map(item => item.target),
    [undefined,1,2,3,4,'backups',undefined])
  // Enter on the expanded parent uses the same verified automatic position.
  const resumed = await press(page,'return')
  assert.equal(resumed.ref,saved.ref)
  assert.equal(resumed.revision,11)
  // First Down moves directly to Slot 1 (never a second selectable Resume).
  await press(page,'down')
  assert.equal(page.model.items[page.model.selected].target,1)
  const slot1View = draw(page,{columns:110,rows:28})
  assert.match(slot1View,/\| ▸ Slot 1 \(locked\)/)
  assert.match(slot1View,/Saved Today 8:32 PM[\s\S]*Played 00:00:42/)
  assert.equal(page.model.aside.frame,manual)
  await press(page,'return')
  assert.match(draw(page),/Cancel/)
  assert.equal(page.model.selected,0)
  await cancel(page)
  assert.equal(page.model.selected,1)
  // Slot 2 lacks a thumbnail frame: show status, never another save's frame.
  await press(page,'down')
  assert.equal(page.model.items[page.model.selected].target,2)
  assert.equal(page.model.aside.frame,undefined)
  assert.match(draw(page,{columns:110,rows:28}),/No preview frame/)
  // Slot 3 is damaged: show recovery status and route to recover.
  await press(page,'down')
  assert.equal(page.model.aside.frame,undefined)
  assert.match(draw(page,{columns:110,rows:28}),/Damaged[\s\S]*Needs recovery/)
  assert.match(draw(page),/Enter Recover/)
  const recover = await press(page,'return')
  assert.equal(recover.kind,'position')
  assert.deepEqual(recover.command,{action:'recover',number:3})
  assert.equal(recover.shown.revision,11)
  // Backups & reset keeps preview free of unrelated frames.
  await press(page,'down')
  await press(page,'down')
  assert.equal(page.model.items[page.model.selected].target,'backups')
  assert.equal(page.model.aside.frame,undefined)
  assert.match(draw(page,{columns:110,rows:28}),/Undo Load[\s\S]*Before Start fresh[\s\S]*Start fresh/)
  await press(page,'left')
  assert.equal(page.model.selected,0)
  assert.equal(page.model.total,2)
  await press(page,'right')
  await press(page,'down')
  await cancel(page)
  assert.equal(page.model.total,2)
  await press(page,'down')
  await page.ready
  assert.equal(page.model.selected,1)
})

test('scrolled games wrap past inline saves with the matching preview and scroll', async () => {
  const titles = Array.from({length:24},(_,i) => 'Map '+String(i).padStart(2,'0'))
  const page = library({read:row => ({...resume,frame:{...frame,id:row.key}})},titles)
  const repeat = name => page.handle({type:'ui',key:{name},repeated:true})
  await page.ready
  draw(page)
  const first = page.selected
  await press(page,'right')
  await repeat('up')
  assert.equal(page.model.total,25)
  await press(page,'up')
  await page.ready
  assert.equal(page.model.total,24)
  assert.equal(page.model.selected,23)
  assert.match(draw(page),/▸ Map 23/)
  assert.ok(page.model.top > 0)
  assert.equal(page.model.aside.frame.id,page.selected)
  const last = page.selected
  await press(page,'right')
  await press(page,'down')
  assert.equal(page.model.items[page.model.selected].target,'backups')
  await repeat('down')
  assert.equal(page.model.items[page.model.selected].target,'backups')
  await press(page,'down')
  await page.ready
  assert.equal(page.selected,first)
  assert.equal(page.model.aside.frame.id,first)
  assert.equal(page.model.top,0)
  assert.equal(page.model.total,24)
  await press(page,'right')
  for (let i=0;i<2;i++) await press(page,'down')
  assert.equal(page.model.selected,1)
  await press(page,'/')
  await page.handle({type:'paste',text:'Map 0'})
  await press(page,'up')
  await press(page,'up')
  assert.equal(page.model.total,10)
  assert.equal(page.model.selected,9)
  assert.notEqual(page.selected,last)
  await press(page,'down')
  assert.equal(page.selected,first)
  page.close()
})

test('manual-only games open occupied slots, never Start fresh, and stale confirmation rechecks', async () => {
  let revision = 1
  const page = library({read:() => ({action:'Saves',revision,slots:[null,slot(2),null,null]}),
    tagFor:() => revision})
  await page.ready
  assert.match(draw(page),/Saves \(1\) ›/)
  await press(page,'return')
  assert.deepEqual(page.model.items.map(item => item.target),[undefined,2])
  assert.doesNotMatch(draw(page),/Start fresh|Backups & reset|Auto ·/)
  await press(page,'return')
  assert.equal(page.owner,'confirm')
  await press(page,'down')
  revision++
  assert.equal((await press(page,'return')).kind,'paint')
  await page.ready
  assert.equal(page.model.total,1)
  await press(page,'return')
  await press(page,'return')
  await press(page,'down')
  const intent = await press(page,'return')
  assert.equal(intent.shown.revision,2)
  assert.equal(intent.command.number,2)
  assert.equal(intent.command.confirmed,'load')
})

test('restart and reset backup decisions stay reachable through Backups & reset with safe defaults', async () => {
  let revision = 11
  const undoThumb = {...frame,id:'undo-thumb'}
  const page = library({
    tagFor:() => revision,
    read:() => ({...saved,revision,slots:saved.slots.map(s => ({...s,locked:true})),thumbnails:{undo:undoThumb}})
  })
  await page.ready
  await press(page,'right')
  for (let i=0;i<5;i++) await press(page,'down')
  assert.equal(page.model.items[page.model.selected].target,'backups')
  await press(page,'return')
  assert.deepEqual(page.model.items.map(item => Object.keys(item).sort()),
    [['action','id','label'],['action','id','label'],['action','id','label']])
  assert.equal(page.model.aside.frame,undoThumb)
  assert.match(draw(page),/Backups & reset[\s\S]*Undo Load[\s\S]*Before Start fresh[\s\S]*Start fresh/)
  await press(page,'return')
  assert.match(draw(page),/Undo Load[\s\S]*Dismiss undo/)
  await cancel(page)
  await press(page,'down')
  assert.equal(page.model.aside.frame,undefined)
  await press(page,'return')
  assert.match(draw(page),/Restore[\s\S]*Dismiss/)
  await cancel(page)
  await press(page,'down')
  await press(page,'return')
  assert.match(draw(page),/locked[\s\S]*Cancel[\s\S]*Replace backup only/)
  assert.equal(page.model.selected,0)
  await press(page,'return')
  assert.match(draw(page),/Backups & reset/)
  // Stale tag while inside Backups & reset confirmation rechecks instead of submitting.
  await press(page,'return')
  await press(page,'down')
  revision++
  assert.equal((await press(page,'return')).kind,'paint')
  await page.ready
  assert.equal(page.model.total,1)
  await press(page,'right')
  for (let i=0;i<5;i++) await press(page,'down')
  await press(page,'return')
  await press(page,'end')
  await press(page,'return')
  await press(page,'down')
  const intent = await press(page,'return')
  assert.equal(intent.command.action,'reset')
  assert.equal(intent.command.replaceBackup,true)
  assert.equal(intent.shown.revision,12)
  assert.equal(intent.shown.automatic,resume.ref)
})

test('Right cannot invent a branch for a new, missing or unverified game', async () => {
  for (const action of ['Play','Locate','Recover','Adopt save','Busy','Unavailable']) {
    const page = library({read:() => ({action,slots:saved.slots})})
    await page.ready
    await press(page,'right')
    assert.equal(page.model.total,1)
    assert.doesNotMatch(draw(page),/→ Saves|Start fresh/)
  }
})

test('Remove is confined to a ready parent and cancellation keeps its saves open', async () => {
  const page = library({read:() => saved,remove:assert.fail},['Map','Map'])
  const repeat = name => page.handle({type:'ui',key:{name},repeated:true})
  const blocked = async () => {
    assert.ok(!page.model.footer.some(item => item.key === 'R'))
    assert.equal(await press(page,'r'),undefined)
  }
  await blocked()
  await page.ready
  await press(page,'tab')
  assert.deepEqual(page.model.items.map(item => item.label),['Add game','Saves','Sort','Search','Remove'])
  await cancel(page)
  await repeat('r')
  assert.equal(page.owner,'menu')
  await press(page,'right')
  await press(page,'r')
  assert.equal(page.owner,'confirm')
  assert.match(draw(page),/Remove Map\?[\s\S]*Enter Cancel · Esc Cancel/)
  assert.ok(page.model.consequence.includes(page.selected.replace('/',':')))
  assert.match(page.model.consequence,/original file, saved progress and settings/)
  await repeat('down')
  assert.equal(page.model.selected,0)
  await press(page,'return')
  assert.match(draw(page),/← Close/)
  await press(page,'r')
  await press(page,'down')
  await cancel(page)
  assert.equal(page.model.selected,0)
  await press(page,'down')
  await blocked()
  await press(page,'down')
  await blocked()
  await press(page,'/')
  await press(page,'r')
  assert.equal(page.model.field.before,'r')
  assert.equal(page.owner,'field')
  for (const action of ['Busy','Unavailable']) {
    const other = library({read:() => ({action}),remove:assert.fail})
    await other.ready
    assert.doesNotMatch(draw(other),/R Remove/)
    assert.equal(await press(other,'r'),undefined)
  }
})

test('Remove shows the edition and game ID for clipped titles and defaults to Cancel', async () => {
  const catalog = emptyCatalogV2()
  catalog.entries = [1,2].map(n => libraryEntryV2({...game,digest:String(n).repeat(64)},
    '/path/'+n+'.gba',1,{ordinal:n,title:'The Adventures of a Very Long Named Explorer in the Mountains Edition '+n}))
  const page = library({catalog,read:() => ({action:'Play'}),remove:assert.fail})
  for (const n of [1,2]) {
    await page.ready
    const selected = page.selected
    await press(page,'r')
    const screen = draw(page,{columns:80,rows:24})
    assert.match(screen,new RegExp('Remove .*….*Edition '+n+'[?]'))
    assert.ok(screen.includes('gba:'+String(n).repeat(8)))
    assert.match(screen,/Enter Cancel · Esc Cancel/)
    await press(page,'return')
    assert.equal(page.owner,'menu')
    assert.equal(page.selected,selected)
    if (n === 1) await press(page,'down')
  }
  page.close()
})

test('Remove submits the displayed managed row once and reports retained copies', async () => {
  const catalog = emptyCatalogV2(), path = '/path/Map.gba'
  const managedCopy = {path,owner:1,device:'2',inode:'3',digest:game.digest}
  catalog.entries = [libraryEntryV2(game,path,1,{ordinal:1,managedCopy})]
  const result = Promise.withResolvers(), calls = []
  const page = library({catalog,read:() => ({action:'Locate'}),
    remove(row) { calls.push(row); return result.promise }})
  await page.ready
  await press(page,'r')
  assert.match(page.model.consequence,/verified Tames copy/)
  await press(page,'up')
  assert.equal(page.model.selected,0)
  await press(page,'down')
  await press(page,'down')
  assert.match(draw(page),/Enter Remove copy · Esc Cancel/)
  await page.handle({type:'ui',key:{name:'return'},repeated:true})
  assert.equal(calls.length,0)
  const first = press(page,'return'), second = press(page,'return')
  result.resolve({removed:true,deletedCopy:false,retainedCopy:true})
  const intent = await first
  assert.deepEqual(await second,intent)
  assert.equal(calls.length,1)
  assert.deepEqual(calls[0].managedCopy,managedCopy)
  assert.equal(calls[0].key,page.selected)
  assert.equal(intent.kind,'library')
  assert.match(intent.notice,/Hidden · Copy retained · Saves kept/)
})

test('Remove distinguishes a busy game, busy catalog and stale selection', async () => {
  for (const [code,lock,message] of [
    ['EBUSY','game',/game is in use/], ['EBUSY','catalog',/Library is busy/],
    ['ESTALE',undefined,/entry changed/], ['EIO',undefined,/Could not remove/]
  ]) {
    const page = library({read:() => ({action:'Play'}),
      async remove() { throw Object.assign(Error(),{code,lock}) }})
    await page.ready
    await press(page,'r')
    await press(page,'down')
    const intent = await press(page,'return')
    assert.equal(intent.kind,'library')
    assert.equal(intent.selected,page.selected)
    assert.match(intent.notice,message)
  }
})

test('unlinked saves expand in place and Locate receives only the chosen game',async () => {
  const catalog = emptyCatalogV2()
  catalog.entries = [libraryEntryV2(game,'/Map.gba',1,{ordinal:1}),
    ...['b','c'].map((id,i) => libraryEntryV2({...game,digest:id.repeat(64)},null,1,
      {ordinal:i+2,legacy:{status:'locate',revision:0,checkpoint:null,battery:'9'.repeat(64)}}))]
  const page = library({catalog,read:row => row.path ? resume : {action:'Locate'},
    locate:row => ({kind:'locate',game:row.game})})
  await page.ready
  const wide = () => layout(page.model,{columns:110,rows:28})
  const original = wide()
  assert.match(draw(page),/Unlinked saves \(2\)/)
  assert.doesNotMatch(draw(page),/gba:/)
  await press(page,'down')
  assert.equal(await press(page,'r'),undefined)
  await press(page,'return')
  await page.ready
  assert.match(draw(page),/Enter Locate/)
  await press(page,'down')
  await page.ready
  assert.deepEqual(wide().preview,original.preview)
  assert.equal(wide().first,original.first)
  assert.deepEqual((await press(page,'return')).game,catalog.entries[2].game)
  await press(page,'up')
  await press(page,'up')
  assert.equal(page.model.aside.frame,undefined)
  await cancel(page)
  assert.equal(page.model.total,2)
  await press(page,'up')
  await page.ready
  assert.equal((await press(page,'return')).ref,resume.ref)
  page.close()
})

test('opening saves at the bottom of a page keeps the game and its slots visible',async () => {
  const page = library({read:() => saved},Array.from({length:17},(_,i) => 'Map '+i))
  await page.ready
  const wide = () => layout(page.model,{columns:110,rows:28})
  const initial = wide()
  const compact = layout(page.model,{columns:64,rows:20})
  page.painted({...compact,visible:true})
  for (let i=1;i<compact.count;i++) await press(page,'down')
  await page.ready
  const game = page.selected
  await press(page,'right')
  const rendered = draw(page)
  assert.match(rendered,/Resume ↓[\s\S]*Auto ·[\s\S]*Slot 1[\s\S]*Slot 4[\s\S]*Backups & reset/)
  assert.deepEqual(wide().preview,initial.preview)
  assert.equal(wide().first,initial.first)
  await press(page,'down')
  assert.equal(await press(page,'a'),undefined)
  await cancel(page)
  assert.equal(page.selected,game)
  assert.doesNotMatch(draw(page),/Slot 4|Backups & reset/)
  page.close()
})

test('tree preserves search, scroll, spacing, local dates and Large 80x24 layout on keyboard and pad', async () => {
  const {menuPage, palette} = await import('../../src/ui/layouts/layout.mjs')
  const {menuLine} = await import('../../src/ui/home-art.mjs')
  const {xboxMenu} = await import('../../src/ui/menu.mjs')
  const at = new Date(2026,5,4,20,41).getTime()
  const localFrame = {...frame,capturedAt:at}
  const thumb1 = {...frame,id:'slot1',capturedAt:new Date(2026,5,4,20,32).getTime(),activeMs:32000}
  const unavailable = {...slot(2),incompatible:true}
  for (const [refDate,expected] of [
    [new Date(2026,5,4,21,0).getTime(),'Today 8:41 PM'],
    [new Date(2026,5,5,9,0).getTime(),'Yesterday 8:41 PM'],
    [new Date(2026,8,10,9,0).getTime(),'Jun 4, 8:41 PM'],
    [new Date(2027,0,2,9,0).getTime(),'Jun 4, 2026, 8:41 PM']
  ]) {
    const dated = library({clock:() => refDate,read:() => ({...resume,frame:localFrame})})
    await dated.ready
    const text = draw(dated,{columns:110,rows:28})
    assert.ok(text.includes('Auto · ' + expected), text)
    assert.ok(text.includes('Saved ' + expected), text)
    dated.close()
  }

  let revision = 11
  const page = library({
    clock:() => new Date(2026,5,4,21,0).getTime(),
    tagFor:() => revision,
    read:() => ({
      ...resume,revision,frame:localFrame,
      slots:[slot(1),unavailable,null,null],
      thumbnails:{1:thumb1},
      undo:{...slot(5),incompatible:true},
      preReset:{...slot(6),incompatible:true}
    })
  },['Alpha Bay','Alpha Creek','Beta Isle'])
  await page.ready

  // Expand, verify continuous guide and blank row before the next game on 80x24 Large and roomy Kitty.
  await press(page,'right')
  for (const pane of [{columns:80,rows:24,protocol:'kitty'},{columns:80,rows:24,protocol:'blocks'},{columns:200,rows:56,protocol:'kitty'}]) {
    const model = {...page.model,menuSize:'large'}
    const view = menuPage(model,pane)
    assert.ok(view.accepts)
    const step = view.menuScale
    const lines = view.plain
    const parentIdx = lines.findIndex(line => line.includes('Alpha Bay'))
    const autoIdx = lines.findIndex(line => line.includes('Auto · Today 8:41 PM'))
    const slot1Idx = lines.findIndex(line => line.includes('Slot 1'))
    const backupsIdx = lines.findIndex(line => line.includes('Backups & reset'))
    const nextIdx = lines.findIndex(line => line.includes('Alpha Creek'))
    assert.equal(autoIdx, parentIdx + step)
    assert.equal(slot1Idx, autoIdx + step)
    assert.ok(backupsIdx > slot1Idx)
    assert.ok(nextIdx > backupsIdx + step, 'expected space before the next game')
    for (let r = slot1Idx; r <= backupsIdx; r += step) assert.ok(lines[r].includes('|'), lines[r])
    if (view.labels) assert.ok(view.labels.every(l => menuLine(l.runs, palette)))
  }

  // Xbox prompts stay coherent on parent, slot and Backups & reset at 80x24 Large.
  const xboxView = () => {
    const model = {...page.model,menuSize:'large'}
    xboxMenu(page,model)
    return menuPage(model,{columns:80,rows:24,protocol:'kitty'})
  }
  assert.match(xboxView().plain.join(' '),/A Resume.*B Close/)
  await press(page,'down')
  assert.equal(page.model.aside.frame,thumb1)
  assert.match(xboxView().plain.join(' '),/A Load.*B Close/)

  // Incompatible slot shows status without another save's frame and explains build requirement.
  await press(page,'down')
  assert.equal(page.model.aside.frame,undefined)
  assert.match(draw(page,{columns:110,rows:28}),/Unavailable[\s\S]*Needs original emulator build/)
  assert.equal((await press(page,'return')).kind,'paint')
  assert.match(page.model.notice,/original emulator build/)

  // Backups & reset with incompatible preReset hides Start fresh and blocks restore.
  await press(page,'down')
  assert.equal(page.model.items[page.model.selected].target,'backups')
  await press(page,'return')
  assert.deepEqual(page.model.items.map(i => i.id),['undo','preReset'])
  await press(page,'return')
  assert.match(page.model.warning,/original emulator build/)
  await cancel(page)
  assert.equal(page.model.items[page.model.selected].target,'backups')

  // Collapse preserves search and scroll.
  await press(page,'left')
  await press(page,'/')
  await page.handle({type:'paste',text:'Alpha'})
  assert.equal(page.model.total,2)
  await press(page,'right')
  assert.equal(page.model.items[page.model.selected].tree,'expanded')
  await press(page,'down')
  await press(page,'left')
  assert.equal(page.model.field.before,'Alpha')
  assert.equal(page.model.total,2)
  assert.equal(page.model.selected,0)
  await press(page,'right')
  await cancel(page)
  assert.equal(page.model.field.before,'Alpha')
  assert.equal(page.model.total,2)
  // Stale tag rechecks before launching Resume from expanded parent.
  await press(page,'right')
  revision++
  assert.equal((await press(page,'return')).kind,'paint')
  await page.ready
  page.close()
})

test('a registered exact save previews only for its game and build, including during import', t => {
  const {dir:root} = storageFixture(t)
  const {defaultBuild:build} = testRegistry.resolve(simulated.id)
  const profile = systemProfile({...simulated, memory:['none'], save:{
    stateBase:1,stateBytes:() => 1,clockFormat:'none',maxima:{state:1,battery:0,clock:0},
    memorySizes:{none:[0]},portable:() => false,accepts:b => b.adapter === build.adapter,layout:() => 1
  }})
  const registry = createRegistry([{profile,builds:[build],factory:profile.id,bridge:null}])
  const {rom,identity:game} = simulated.probe('fixture.sim')
  const row = {game,path:join(root,'Game.sim')}
  writeFileSync(row.path,rom)
  const {width,height} = profile
  const shot = {game,build,frameNumber:1,activeMs:5,capturedAt:10,width,height,format:'xrgb8888-le',
    cartridge:'none',clock:'none',payloads:{state:Buffer.of(1),frame:Buffer.alloc(width*height*4,255)}}
  const lock = lockGame(game,root)
  try {
    const positions = positionReader(build,undefined,registry.saveProfile)
    const ref = prepareGenerationV2(shot,true,game,positions)(lock)
    const index = checkpointIndex(emptyIndexV2(game),build,ref)
    index.slots[0] = {ref,name:'Test',locked:false}
    writeFileSync(join(lock.dir,'game.json'),indexV2Codec.encode(index))
    const read = target => previewReaderV2(root,row,target,registry).read({root,row})
    const result = read(build)
    assert.equal(result.action,'Resume')
    assert.equal(result.frame.id,ref.hash)
    assert.equal(result.thumbnails[1].id,ref.hash)
    assert.equal(verifiedProgress(root,row,build,registry),true)
    const wrong = {...build,revision:'2'}
    assert.deepEqual(read(wrong),{action:'Recover'})
    assert.equal(verifiedProgress(root,row,wrong,registry),false)
    writeFileSync(row.path,Buffer.from('unrelated'))
    assert.deepEqual(read(build),{action:'Locate'})
  } finally { lock.close() }
})

test('the registered mGBA reader still checks the embedded ROM identity before Resume', t => {
  const {dir:root} = storageFixture(t)
  const {defaultBuild:build,profile} = v2Registry.resolve('gba')
  const rom = testRom(), game = profile.identify(rom)
  const row = {game,path:join(root,'Game.gba')}
  writeFileSync(row.path,rom)
  const lock = lockGame(game,root)
  try {
    const shot = savedMoment(build,1)
    shot.payloads.state.writeUInt32LE((crc32(rom) ^ 1) >>> 0,8)
    shot.payloads.frame.fill(255)
    const ref = prepareGenerationV2(shot,true,game,positionReader(build))(lock)
    const index = checkpointIndex(emptyIndexV2(game),build,ref)
    writeFileSync(join(lock.dir,'game.json'),indexV2Codec.encode(index))
    assert.deepEqual(previewReaderV2(root,row).read({root,row}),{action:'Recover'})
  } finally { lock.close() }
})

test('an unusable essential binding explains the affected action and blocks play and slots', async t => {
  const {dir:root} = storageFixture(t)
  const profile = systemProfile({...simulated,bindings:{jump:'escape'}})
  const systems = createRegistry([{profile,builds:testRegistry.resolve(simulated.id).builds,
    factory:profile.id,bridge:null}])
  const catalog = emptyCatalogV2()
  catalog.entries = [libraryEntryV2(simulated.probe('fixture.sim').identity,'/game.sim',1,{ordinal:1})]
  const path = join(root,'Game.sim')
  writeFileSync(path,simulated.probe('fixture.sim').rom)
  const pages = launchPagesV2({systems,settingsMenu:assert.fail,inspectCore:() => ({status:'ready'})})
  const requested = await pages.resolve({kind:'open',path},{root})
  assert.equal(requested.screen,'setup')
  assert.match(requested.message,/jump.*Controls/)
  for (const result of [{action:'Play'},saved]) {
    const page = candidateLibrary({system:profile.id,systems,catalog,read:() => result,tagFor:() => 'fixed'})
    await page.ready
    assert.match(page.model.notice,/jump.*Controls/)
    assert.equal(page.model.items[0].action,'Unavailable')
    assert.equal((await press(page,'return')).kind,'paint')
    assert.equal(await press(page,'right'),undefined)
    assert.equal(page.model.items.length,1)
    assert.equal((await cancel(page)).kind,'console')
    page.close()
  }
})

test('offline libraries allow confirmed removal only for the verified managed copy', async t => {
  const {dir:root,root:parent} = storageFixture(t)
  const path = join(parent,'Original.gba')
  writeFileSync(path,testRom())
  const token = await inspectSelection(path)
  const imported = await previewImports(root,[{label:'Original',token}],{inspect:() => ({status:'ready'})}).confirm()
  assert.equal(imported.count,1)
  const [entry] = peekCatalogV2(root).entries
  const before = snapshot(root)
  for (const status of ['incompatible','missing']) {
    const pages = launchPagesV2({settingsMenu:assert.fail,inspectCore:() => ({status})})
    const nav = navigation({root,pages,context:() => ({}),changed(){},open:assert.fail})
    const picker = await pages.consoleMenu({root})
    const page = await nav.route(press(picker,'return'),picker)
    await page.ready
    assert.equal(page.model.items[0].action,'Recover')
    assert.match(page.model.notice,/npm run core/)
    for (const key of ['a','s','right']) assert.equal(await press(page,key),undefined)
    assert.deepEqual(page.model.footer.map(item => item.key),['Enter','/','R','Esc'])
    await press(page,'r')
    assert.equal(page.model.items[page.model.selected].id,'cancel')
    assert.match(page.model.consequence,/verified Tames copy/)
    await cancel(page)
    assert.deepEqual(snapshot(root),before)
    if (status === 'missing') {
      await press(page,'r')
      await press(page,'down')
      const result = await press(page,'return')
      assert.match(result.notice,/Copy removed/)
      assert.equal(existsSync(entry.path),false)
      assert.deepEqual(readFileSync(path),testRom())
    }
    page.close()
    await nav.dispose()
  }
})

test('recovery exports the active battery independently of the checkpoint, ROM and core',async t => {
  const io = storageFixture(t)
  const {defaultBuild:build,profile} = v2Registry.resolve('gba')
  const rom = testRom(), game = profile.identify(rom)
  const writer = await openCurrentWriter(io.dir)
  const path = join(io.root,'Game.gba')
  writeFileSync(path,rom)
  const moment = savedMoment(build,7)
  moment.payloads.frame.fill(255)
  let statePath
  try {
    const [lock] = writer.claim({games:[game]}).sessions.values()
    const ref = prepareGenerationV2(moment,true,game,positionReader(build))(lock)
    const index = checkpointIndex(emptyIndexV2(game),build,ref)
    writeFileSync(join(lock.dir,'game.json'),indexV2Codec.encode(index))
    statePath = join(lock.dir,'generations',ref.id,'state.bin')
    unlinkSync(statePath)
  } finally { writer.close() }
  for (const scenario of ['missing-core','missing-game','missing-state','damaged-state']) {
    const canAdopt = scenario === 'missing-state'
    const entry = {game,path:canAdopt || scenario === 'damaged-state' ? path : join(io.root,'Missing.gba')}
    if (scenario === 'damaged-state') writeFileSync(statePath,Buffer.of(1),{mode:0o600})
    const before = io.snapshot()
    const status = scenario === 'missing-core' ? 'missing' : 'ready'
    const page = await recoveryMenu({root:io.dir,entry,report:recoveryFailure('setup'),
      recoverHistory:options => candidateRecovery({...options,systems:v2Registry,
        run:assert.fail,present:assert.fail,inspect:() => ({status})})})
    try {
      const actions = page.model.items.map(item => item.id)
      assert.deepEqual(actions,['cancel',...(canAdopt ? ['adopt'] : []),'cartridge','inspect','copy'])
      if (canAdopt) press(page,'down')
      press(page,'down')
      const field = press(page,'return')
      const destination = join(io.root,scenario)
      await field.handle({type:'paste',text:destination})
      const prompt = await press(field,'return')
      assert.match(prompt.model.consequence,/65536 bytes.*Clock none/)
      assert.equal(existsSync(destination),false)
      press(prompt,'down')
      const copied = await press(prompt,'return')
      assert.match(copied.model.warning,/Copy verified/)
      assert.deepEqual(readBackup(destination).payloads,{battery:moment.payloads.battery})
    } finally { await page.close() }
    assert.deepEqual(io.snapshot(),before)
  }
})

test('offline recovery respects the owner, confirms only verified cartridge export and never launches', async t => {
  const {dir:root} = storageFixture(t)
  const calls = []
  const entry = {game,path:null}
  const verified = {game,cartridge:'sram',size:32768,clock:'none',canTravel:true,exportOnly:true}
  let portable = verified
  let reason = 'setup'
  const owner = {
    inspect:() => ({report:recoveryFailure(reason),choices:[],pending:false,portable}),
    backup:destination => calls.push(destination),
    exportSave(request) { calls.push(request); return {status:'copied',destination:request.destination} }
  }
  function history({entry,back}) {
    return candidateRecoveryMenu({entry,owner,back,close() {},pathField:options =>
      pathField({...options,parse:value => value})})
  }
  const pages = launchPagesV2({settingsMenu:assert.fail,inspectCore:() => ({status:'missing'})})
  pages.recoverHistory = history
  const nav = navigation({root,pages,context:() => ({}),changed(){},open:assert.fail})
  t.after(nav.dispose)
  const catalog = emptyCatalogV2()
  catalog.entries = [libraryEntryV2(game,join(root,'Missing.gba'),1,{ordinal:1})]
  const page = await nav.initial({kind:'library'},{screen:'library',system:'gba',catalog})
  await page.ready
  assert.equal(await press(page,'r'),undefined)
  const missing = candidateLibrary({catalog,root,system:'gba'})
  await missing.ready
  assert.equal(missing.model.items[0].action,'Locate')
  assert.ok(missing.model.footer.some(item => item.key === 'B'))
  assert.equal((await press(missing,'b')).kind,'recovery')
  missing.close()
  const recovery = await nav.route(await press(page,'return'),page)
  page.close()
  const ids = page => page.model.items.map(item => item.id)
  assert.deepEqual(ids(recovery),['cancel','cartridge','inspect','copy'])
  assert.doesNotMatch(recovery.model.description,/checkpoint|adopt/i)
  const enter = async (page,path) => {
    await page.handle({type:'paste',text:path})
    return press(page,'return')
  }
  press(recovery,'down')
  const prompt = await enter(press(recovery,'return'),'/export')
  assert.match(prompt.model.consequence,/GBA a{12}.*32768 bytes/)
  assert.equal(prompt.model.selected,0)
  assert.deepEqual(calls,[])
  press(prompt,'down')
  const copied = await press(prompt,'return')
  assert.deepEqual(calls,[{choice:portable,destination:'/export',kind:'cartridge',confirmed:'export'}])
  press(copied,'end')
  const backup = await enter(press(copied,'return'),'/backup')
  assert.equal(calls[1],'/backup')
  assert.match(backup.model.warning,/unverified/)
  press(backup,'end')
  press(backup,'up')
  assert.match(press(backup,'return').model.description,/Game gba a{12}/)
  for (reason of ['missing-game','setup']) {
    const open = () => recoveryMenu({root,entry,report:recoveryFailure(reason),recoverHistory:history})
    assert.deepEqual(ids(await open()),['cancel','cartridge','inspect','copy'])
    for (const choice of [{canTravel:false},{exportOnly:false},{orphan:true,exportOnly:false}]) {
      portable = {...verified,...choice}
      assert.deepEqual(ids(await open()),['cancel','inspect','copy'])
      portable = verified
    }
  }
  for (const gate of ['busy','no-history']) {
    const blocked = await recoveryMenu({entry,report:recoveryFailure(gate),recoverHistory:assert.fail})
    assert.ok(!ids(blocked).includes('inspect'))
  }
  const disabled = createRegistry([{system:'gba',label:'Inactive',status:'disabled'}])
  const restricted = navigation({root,context:() => ({}),pages:{systems:disabled,recoverHistory(options) {
    assert.equal(options.inspectOnly,true)
    reason = 'busy'
    return history(options)
  }}})
  assert.deepEqual(ids(await restricted.recovery(entry,recoveryFailure('setup'))),['cancel','inspect','copy'])
  await restricted.dispose()
})
