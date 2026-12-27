import test from 'node:test'
import assert from 'node:assert/strict'
import {writeFileSync} from 'node:fs'
import {join} from 'node:path'
import {candidateLibrary} from '../../src/app/library.mjs'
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
    [{action:'Saves',slots:[{},null,{},null]},'Saves (2)','Open','saves'],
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
    if (kind === 'play') assert.equal(intent.id,page.selected.replace('/',':'))
    if (preview === resume) {
      assert.equal(intent.ref,preview.ref)
      assert.equal(intent.revision,11)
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
  assert.equal(page.model.aside,undefined)
  revision++
  reads[1].resolve(resume)
  await Promise.resolve()
  assert.equal(reads[2].tag,2)
  reads[2].resolve({action:'Play'})
  await page.ready
  assert.equal(page.model.aside.art,'cartGBA')
  revision++
  assert.equal((await press(page,'return')).kind,'paint')
  assert.equal(page.model.aside,undefined)
  assert.equal(reads.length,4)
  page.close()
  assert.ok(reads[3].signal.aborted)
  reads[3].resolve(resume)
  await page.ready
  assert.equal(paints,1)
})

test('keep graphemes, title suffix and a measured preview with both times', async () => {
  const title = 'North '+'🌲'.repeat(90)+' South'
  const page = library({read:() => resume},[title])
  await page.ready
  for (const [columns, rows] of [[64,20],[96,22],[136,42]]) {
    const screen = layout(page.model,{columns,rows})
    const line = screen.plain[screen.selectedRow]
    assert.match(line,/North .*….*South +Resume/u)
    assert.doesNotMatch(line,/�/u)
    if (columns === 64) assert.equal(screen.art,undefined)
    else {
      assert.match(screen.plain.join('\n'),/Saved 2026-06-04 13:45 UTC[\s\S]*Played 00:01:04/)
      const pane = {columns,rows,pixels:{width:columns*9,height:rows*18}}
      const {size} = imageBox(frame,screen.art.frame,pane)
      assert.equal(size.width / size.height,1.5)
    }
  }
  const dup = library({read:() => resume},[title,title])
  await dup.ready
  const screen = layout(dup.model,{columns:64,rows:20})
  assert.match(screen.plain[screen.selectedRow],/…a+0 +Resume/)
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
