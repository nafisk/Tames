import assert from 'node:assert/strict'
import {libraryPages} from '../../src/app/library.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {storageFixture, snapshot} from '../fixtures/storage.mjs'
import {gameKey, libraryEntry, peekCatalog, readCatalog, updateCatalog} from '../../src/data/library/catalog.mjs'
import {browse, favorite, locate, rememberView, resolveId, rowAction} from '../../src/data/library/query.mjs'
import {lockGame} from '../../src/data/lock.mjs'
import {capture} from '../fixtures/records.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {initializeIndex, publishIndex, checkpointIndex} from '../../src/data/storage/index.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {hideGame} from '../../src/data/library/activity.mjs'
import {pastedPath} from '../../src/data/library/import.mjs'
import {previewAdd, readPreview} from '../../src/data/preview.mjs'
import {isManagedCopy} from '../../src/data/library/managed.mjs'
import {readGba} from '../../src/systems/identity.mjs'

const {library} = libraryPages

function collection(t) {
  const {root, dir} = storageFixture(t)
  const folder = join(root, 'Games here')
  fs.mkdirSync(folder)
  function put(name, variant = 0) {
    const rom = testRom()
    rom[30000] = variant
    const path = join(folder, name)
    fs.writeFileSync(path, rom)
    return path
  }
  return {dir, folder, put, add: input => previewAdd(input, {root: dir, cwd: folder})}
}

test('preview inspects one folder once, adds references in place and keeps the existing target', async t => {
  const {dir, folder, put, add} = collection(t)
  const existing = put('Existing.gba')
  await (await add(existing)).confirm()
  const key = gameKey(readGba(existing).identity)
  await updateCatalog(dir, data => {
    data.entries[0].activity = {order: 1, playedAt: 1000}
    data.target = {key, order: 1}
    data.nextOrder = 2
  })
  const first = put('- First.GBA', 2)
  put('Duplicate.gba', 2)
  put('Another.gba', 3)
  put('Unsupported.gb', 4)
  fs.writeFileSync(join(folder, 'Invalid.gba'), 'not a game')
  fs.mkdirSync(join(folder, 'Nested'))
  put('Nested/Leaf.gba', 5)
  fs.symlinkSync(first, join(folder, 'Link.gba'))
  fs.symlinkSync(join(folder, 'Nested'), join(folder, 'Linked directory'))
  const before = snapshot(folder)
  const readdir = fs.readdirSync
  const scan = t.mock.method(fs, 'readdirSync', (...args) => readdir(...args))
  const preview = await add('"' + folder + '"')
  assert.deepEqual(preview.counts, {new: 2, duplicate: 2, unsupported: 1, skipped: 4})
  assert.ok(preview.items.every(row => row.reason))
  assert.equal((await readCatalog(dir)).entries.length, 1)
  const [a, b] = await Promise.all([preview.confirm(), preview.confirm()])
  assert.deepEqual(a, b)
  assert.equal(a.count, 2)
  assert.equal(a.selected, gameKey(readGba(first).identity))
  assert.equal(scan.mock.calls.filter(call => call.arguments[0] === folder).length, 1)
  scan.mock.restore()
  const catalog = await readCatalog(dir)
  assert.equal(catalog.entries.length, 3)
  assert.equal(catalog.views.library.selected, a.selected)
  assert.deepEqual(catalog.target, {key, order: 1})
  assert.ok(catalog.entries.every(row => isManagedCopy(dir, row.game, row.path)))
  assert.deepEqual(catalog.entries.map(row => row.title), ['Existing', '- First', 'Another'])
  assert.deepEqual(snapshot(folder), before)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['catalog.lock', 'library.backup.json', 'library.json', 'roms'])
  const again = await add(folder)
  assert.equal(again.counts.new, 0)
  assert.equal((await again.confirm()).count, 0)
  assert.deepEqual(await readCatalog(dir), catalog)
})

test('a cancelled preview cannot be approved later, and replacing a game needs a new decision', async t => {
  const {dir, put, add} = collection(t)
  const path = put('Same name.gba')
  const before = await readCatalog(dir)
  const cancelled = await add(path)
  await cancelled.cancel()
  assert.equal((await cancelled.confirm()).status, 'cancelled')
  assert.deepEqual(await readCatalog(dir), before)
  const preview = await add(path)
  put('Same name.gba', 17)
  const replacement = await preview.confirm()
  assert.equal(replacement.status, 'changed')
  assert.notEqual(replacement.preview.items[0].game.digest, preview.items[0].game.digest)
  assert.deepEqual(await readCatalog(dir), before)
  await replacement.preview.confirm()
  assert.deepEqual((await readCatalog(dir)).entries[0].game, readGba(path).identity)
})

test('a concurrent hide requires fresh approval to restore a duplicate', async t => {
  const {dir, put, add} = collection(t)
  const path = put('One.gba')
  await (await add(path)).confirm()
  const copy = put('Copy.gba')
  const preview = await add(copy)
  const game = readGba(path).identity
  const hidden = await hideGame(dir, game)
  const changed = await preview.confirm()
  assert.equal(changed.status, 'changed')
  assert.deepEqual(await readCatalog(dir), hidden)
  assert.equal(changed.preview.items[0].reason, 'Re-add removed game')
  await changed.preview.confirm()
  const after = await readCatalog(dir)
  assert.equal(after.entries.length, 1)
  assert.equal(after.entries[0].hidden, false)
  assert.ok(isManagedCopy(dir, after.entries[0].game, after.entries[0].path))
  assert.equal(after.target, null)
})

test('a dropped path stays text and links or new files cannot broaden the selection', async t => {
  const {dir, folder, put, add} = collection(t)
  const hostile = put('- $(touch MARKER) ; &.gba')
  assert.equal(pastedPath('"' + hostile + '"'), hostile)
  assert.equal(pastedPath('Game\\ File.gba', folder), join(folder, 'Game File.gba'))
  assert.throws(() => pastedPath('"missing quote'))
  assert.throws(() => pastedPath(''))
  await assert.rejects(add('bad path'), {input: 'bad path'})
  const preview = await add(folder)
  put('New arrival.gba', 3)
  await preview.confirm()
  assert.equal((await readCatalog(dir)).entries.length, 1)
  assert.equal(fs.existsSync(join(folder, 'MARKER')), false)
  const replacement = await add(folder)
  fs.renameSync(folder, folder + '.moved')
  fs.symlinkSync(folder + '.moved', folder)
  await assert.rejects(replacement.confirm(), /folder changed/)
  assert.equal((await add(folder)).counts.skipped, 1)
  assert.equal((await readCatalog(dir)).entries.length, 1)
})

test('a thousand local titles browse without game files, a running core or a recent cache', async t => {
  const {dir} = collection(t)
  await updateCatalog(dir, data => {
    data.nextOrder = 4
    data.entries = Array.from({length: 1000}, (_, i) => {
      const game = {system: 'gba', digest: checksum('game-' + i)}
      const row = libraryEntry(game, '/never-opened/' + i + '/Title ' + (i % 998) + '.gba', 1)
      if (i >= 995 && i < 998) row.activity = {order: i - 994, playedAt: 1000 - i}
      return row
    })
  })
  const catalog = peekCatalog(dir)
  const {rows, showConsolePicker} = browse(catalog)
  assert.equal(rows.length, 1000)
  assert.equal(showConsolePicker, false)
  assert.deepEqual(rows.slice(0, 4).map(row => row.label), ['Title 997', 'Title 996', 'Title 995', 'Title 0'])
  assert.equal(new Set(rows.map(row => row.id)).size, 1000)
  assert.ok(rows.every(row => /^gba:[a-f0-9]{8,64}$/.test(row.id)))
  assert.equal(browse(catalog, {view: 'alphabetical'}).rows[0].label, 'Title 0')
  assert.equal(browse(catalog, {view: 'recent'}).rows.length, 3)
  assert.equal(browse(catalog, {view: 'recent', search: 'title 9'}).rows.length, 3)
  assert.equal(browse(catalog, {search: 'TITLE 0'}).rows.length, 2)
  assert.equal(browse(catalog, {search: 'unknown title'}).selected, null)
  await favorite(dir, rows[45].game, true)
  await rememberView(dir, 'library', rows[45].key, 40)
  await rememberView(dir, 'favorites', rows[45].key, 0)
  await rememberView(dir, 'recent', rows[1].key, 1)
  const next = peekCatalog(dir)
  assert.equal(browse(next).selected, rows[45].key)
  assert.equal(browse(next).scroll, 40)
  assert.equal(browse(next, {view: 'recent'}).selected, rows[1].key)
  assert.equal(browse(next, {view: 'favorites'}).rows.length, 1)
  assert.equal(browse(next, {view: 'favorites', search: 'unrelated'}).selected, null)
  await hideGame(dir, rows[45].game)
  const removed = browse(peekCatalog(dir), {previousIndex: 45})
  assert.equal(removed.selected, rows[46].key)
  assert.equal(removed.index, 45)
  assert.deepEqual(fs.readdirSync(dir).sort(), ['catalog.lock', 'library.backup.json', 'library.json'])
})

test('IDs extend only for visible collisions, independently of the current search or view', async t => {
  const {dir} = collection(t)
  const prefix = 'd00df00d'
  const games = ['ab1', 'ab2', 'ab10'].map(suffix =>
    ({system: 'gba', digest: (prefix + suffix).padEnd(64, 'e')}))
  const catalog = await updateCatalog(dir, data => {
    data.entries = games.map((game, i) => libraryEntry(game, '/fixture/' + i + '.gba', 1))
    data.entries[2].hidden = true
    data.entries[0].favorite = true
  })
  const [one, two] = browse(catalog).rows
  assert.equal(one.id, 'gba:' + prefix + 'ab1')
  assert.equal(two.id, 'gba:' + prefix + 'ab2')
  assert.equal(browse(catalog, {view: 'favorites'}).rows[0].id, one.id)
  assert.deepEqual(resolveId(catalog, one.id).game, games[0])
  assert.deepEqual(resolveId(catalog, 'gba:' + games[1].digest).game, games[1])
  assert.throws(() => resolveId(catalog, 'gba:' + prefix), {code: 'EAMBIGUOUS'})
  assert.throws(() => resolveId(catalog, 'gba:' + games[2].digest), {code: 'ENOENT'})
  for (const id of ['gba:1234567', prefix, 'gba:1234567g', one.id + '\n'])
    assert.throws(() => resolveId(catalog, id), {code: 'EINVAL'})
  await hideGame(dir, games[1])
  assert.equal(browse(peekCatalog(dir)).rows[0].id, 'gba:' + prefix)
  assert.deepEqual(resolveId(peekCatalog(dir), 'gba:' + prefix).game, games[0])
})

test('locate requires the same bytes, survives removal and keeps a saved position', async t => {
  const {dir, folder, put, add} = collection(t)
  const path = put('Old.gba')
  const wrong = put('Other.gba', 7)
  await (await add(path)).confirm()
  const row = browse(peekCatalog(dir)).rows[0]
  const {game} = row
  const lock = lockGame(game, dir)
  let ref
  try {
    const base = initializeIndex(lock)
    const position = capture(25)
    ref = stageGeneration(lock, position)
    publishIndex(lock, base, checkpointIndex(base, position.build, ref))
  } finally { lock.close() }
  assert.equal(rowAction(row, {available: false}), 'Check setup')
  assert.equal(rowAction(row, {recovery: {reason: 'ready'}}), 'Resume')
  assert.equal(rowAction(row, {recovery: {reason: 'new'}}), 'Play')
  assert.equal(rowAction(row, {recovery: {reason: 'damaged-checkpoint'}}), 'Recover')
  // Managed copy survives moving the original source file.
  const moved = join(folder, 'Moved.gba')
  fs.renameSync(path, moved)
  assert.equal(rowAction(row, {recovery: {reason: 'ready'}}), 'Resume')
  // Legacy linked entries use Locate when the source moves.
  await updateCatalog(dir, data => { data.entries[0].path = path })
  const linked = browse(peekCatalog(dir)).rows[0]
  assert.equal(rowAction(linked), 'Locate')
  assert.deepEqual(await locate(dir, game, wrong), {status: 'mismatch', actions: ['add', 'cancel']})
  assert.equal(resolveId(peekCatalog(dir), row.id).path, path)
  assert.equal((await locate(dir, game, moved)).status, 'located')
  assert.equal(resolveId(peekCatalog(dir), row.id).path, moved)
  await favorite(dir, game, true)
  await hideGame(dir, game)
  assert.throws(() => resolveId(peekCatalog(dir), row.id), {code: 'ENOENT'})
  await (await add(moved)).confirm()
  assert.equal(resolveId(peekCatalog(dir), row.id).favorite, true)
  const reopened = lockGame(game, dir)
  try { assert.deepEqual(initializeIndex(reopened).histories[0].current, ref) }
  finally { reopened.close() }
})

test('a passive browse or cancelled add never creates the library or replays a pending update', async t => {
  const f = collection(t)
  const missing = join(f.dir, 'missing')
  assert.deepEqual(browse(peekCatalog(missing)).rows, [])
  assert.ok(!fs.existsSync(missing))
  await (await f.add(f.put('Initial.gba'))).cancel()
  assert.deepEqual(fs.readdirSync(f.dir), [])
  await (await f.add('Initial.gba')).confirm()
  const primary = join(f.dir, 'library.json')
  const pending = join(f.dir, 'catalog.pending.json')
  fs.copyFileSync(primary, pending)
  assert.throws(() => peekCatalog(f.dir), {code: 'ECATALOG'})
  assert.ok(fs.existsSync(pending))
})

import {layout} from '../../src/ui/layouts/layout.mjs'
import {build} from '../fixtures/records.mjs'
const press=(page,name)=>page.handle({type:'ui',key:{name}})
const cancel=page=>page.handle({type:'cancel'})

test('search and scroll handle 1000 entries plus starters and ignore late pictures',async t=>{
  const {dir}=collection(t)
  await updateCatalog(dir,catalog=>{
    catalog.entries=Array.from({length:1000},(_,i)=>{
      const row=libraryEntry({system:'gba',digest:checksum('row'+i)},'/missing/Game '+i+'.gba',1)
      if (i%4===0) row.favorite=true
      if (i%5===0) row.activity={order:i+1,playedAt:i+1}
      return row
    })
    catalog.nextOrder=1001
  })
  const gate=Promise.withResolvers(), calls=[]
  const options={root:dir,available:true,read:async ({row})=>{
    calls.push(row.key)
    if (calls.length===1) return gate.promise
    return {action:'Play'}
  }}
  const page=await library(options)
  // 1000 user entries + 2 built-in starters + "+ Add game" row.
  assert.equal(page.model.total,1003)
  assert.ok(page.model.items.length<150)
  const initial=page.selected
  for(let i=0;i<50;++i) await press(page,'down')
  gate.resolve({action:'Resume',frame:{id:'stale'}})
  await page.ready
  assert.equal(calls.length,2)
  assert.notEqual(page.selected,initial)
  assert.equal(page.model.aside.art,'cartGBA')
  await press(page,'end')
  const screen=layout(page.model,{columns:80,rows:24})
  assert.ok(screen.top>0)
  assert.match(screen.plain.join(' '),/\+ Add game/)
  page.painted({...screen,visible:true})
  await press(page,'home')
  await page.ready
  await press(page,'/')
  await page.handle({type:'paste',text:'no-such-title-99999'})
  assert.equal(page.model.total,0)
  await cancel(page)
  assert.equal(page.model.total,1003)
  assert.equal(page.owner,'menu')
  assert.equal((await cancel(page)).kind,'console')
  assert.equal(fs.existsSync(join(dir,'games')),false)
  page.close()
})

test('an identical library preview keeps the displayed page ready for Escape',async t=>{
  const {dir,put,add}=collection(t)
  await (await add(put('Town.gba'))).confirm()
  for (const result of [{action:'Play'}, {action:'Locate'}, {action:'Resume',frame:{id:'picture'}}]) {
    const focus=inputFocus({owner:'menu',resolve:()=>undefined})
    const read=Promise.withResolvers()
    const page=await library({root:dir,available:true,read:()=>read.promise,changed:()=>focus.beginPaint()})
    t.after(()=>page.close())
    const original=page.model
    focus.presented(focus.beginPaint())
    read.resolve(result)
    await page.ready
    const key=focus.route({type:'key',key:{name:'escape'}},1)
    if (result.action==='Play') {
      assert.deepEqual(page.model,original)
      assert.equal(key?.type,'cancel')
    } else {
      assert.notDeepEqual(page.model,original)
      assert.equal(key,undefined)
    }
  }
})

test('selected preview checks the real bytes, shows all actions and preserves saves on removal',async t=>{
  const {dir,folder,put,add}=collection(t)
  const path=put('Town.gba')
  await (await add(path)).confirm()
  const options={root:dir,build,available:true}
  async function show(action,extra) {
    const page=await library({...options,...extra})
    t.after(()=>page.close())
    await page.ready
    assert.equal(page.model.items[0].action,action)
    return page
  }
  const fresh=await show('Play')
  assert.match(fresh.model.aside.label,/Ready to play/)
  assert.equal((await press(fresh,'return')).kind,'play')
  assert.equal((await press(await show('Check setup',{available:false}),'return')).kind,'setup')
  const row=browse(peekCatalog(dir)).rows[0]
  const lock=lockGame(row.game,dir)
  function publish(seed) {
    const base=initializeIndex(lock), position=capture(seed)
    const ref=stageGeneration(lock,position)
    publishIndex(lock,base,checkpointIndex(base,build,ref))
    return ref
  }
  let second
  try {
    publish(11)
    let reads=0
    const resumed=await show('Resume',{read:async request=>{
      const result=readPreview(request)
      if (!reads++) second=publish(12)
      return result
    }})
    assert.equal(reads,2)
    assert.equal(resumed.model.aside.frame.id,second.hash)
    const graphic=layout(resumed.model,{columns:209,rows:56})
    assert.equal(graphic.art.frame.x,graphic.preview.x)
    assert.equal(graphic.art.frame.y,graphic.preview.y)
    assert.equal(graphic.art.frame.width,graphic.preview.width)
    assert.ok(graphic.art.frame.height<=graphic.preview.height)
    assert.match(graphic.plain.join(' '),/Played/)
    assert.equal((await press(resumed,'return')).id,'gba:'+row.game.digest)
  } finally { lock.close() }
  const before=snapshot(join(dir,'games'))
  const saved=await show('Resume')
  assert.equal(saved.model.aside.frame.pixels[0],0x0d0d0d0d)
  const managedPath=peekCatalog(dir).entries[0].path
  assert.ok(isManagedCopy(dir,row.game,managedPath))
  const dialog=await press(saved,'r')
  await press(dialog,'down')
  await press(dialog,'return')
  assert.equal(browse(peekCatalog(dir)).rows.length,0)
  assert.equal(fs.existsSync(managedPath),false)
  assert.equal(fs.existsSync(path),true)
  await (await add(path)).confirm()
  assert.equal((await show('Resume')).model.aside.frame.id,second.hash)
  // Verify Locate on a legacy linked entry whose source file moves.
  await updateCatalog(dir,data=>{ data.entries[0].path=path })
  const moved=join(folder,'Moved.gba')
  fs.renameSync(path,moved)
  const locatePage=await press(await show('Locate'),'return')
  const wrong=put('Other.gba',4)
  locatePage.handle({type:'paste',text:wrong})
  const mismatch=await press(locatePage,'return')
  assert.equal(mismatch.screen,'mismatch')
  await press(mismatch,'down')
  assert.equal((await press(mismatch,'return')).screen,'import')
  assert.equal(peekCatalog(dir).entries[0].path,path)
  await locate(dir,row.game,moved)
  assert.deepEqual(snapshot(join(dir,'games')),before)
  fs.unlinkSync(join(dir,'games','gba',row.game.digest,'generations',second.id,'manifest.json'))
  assert.equal((await press(await show('Recover'),'return')).kind,'recovery')
})
