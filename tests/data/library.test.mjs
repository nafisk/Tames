import assert from 'node:assert/strict'
import {libraryPages} from '../../src/app/library.mjs'
import {resolveLaunch} from '../../src/app/launch.mjs'
import {inspectCommand} from '../../src/app/inspection.mjs'
import {inputFocus} from '../../src/ui/controls/focus.mjs'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {archive} from '../fixtures/archive.mjs'
import {storageFixture, snapshot} from '../fixtures/storage.mjs'
import {gameKey, libraryEntry, peekCatalog, readCatalog, updateCatalog} from '../../src/data/library/catalog.mjs'
import {browse, favorite, locate, rememberView, resolveId, rowAction} from '../../src/data/library/query.mjs'
import {lockCatalog, lockGame, lockGuard} from '../../src/data/lock.mjs'
import {capture} from '../fixtures/records.mjs'
import {stageGeneration} from '../../src/data/storage/generation.mjs'
import {initializeIndex, publishIndex, checkpointIndex} from '../../src/data/storage/index.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {hideGame, recordActivityV2, removeGame, removeGameV2, reserveOrderV2} from '../../src/data/library/activity.mjs'
import {previewImports, withCatalogWriter} from '../../src/app/reconcile.mjs'
import {inspectSelection} from '../../src/data/library/selection.mjs'
import {pastedPath} from '../../src/data/library/import.mjs'
import {previewAdd, readPreview} from '../../src/data/preview.mjs'
import {isManagedCopy} from '../../src/data/library/managed.mjs'
import {readGba} from '../../src/systems/identity.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'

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

test('v1 Locate verifies one ZIP member, keeps progress and reopens without the archive', async t => {
  const {dir,folder,put} = collection(t)
  const path = put('Town.gba')
  const {identity:game,rom} = readGba(path)
  fs.unlinkSync(path)
  const key = gameKey(game)
  const row = {...libraryEntry(game,path,1),title:'My Town',favorite:true,activity:{order:1,playedAt:100}}
  await updateCatalog(dir,data => {
    data.entries.push(row)
    data.target = {key,order:1}
    data.nextOrder = 2
  })
  const lock = lockGame(game,dir)
  try {
    const base = initializeIndex(lock)
    const ref = stageGeneration(lock,capture(25))
    publishIndex(lock,base,checkpointIndex(base,build,ref))
  } finally { lock.close() }
  const saves = snapshot(join(dir,'games'))
  const before = snapshot(dir)
  const packed = join(folder,'東京.ZIP')
  const match = {name:'games/Correct.gba',data:rom,method:8}
  const wrong = {name:'Town.gba',data:fs.readFileSync(put('Other.gba',7))}
  const write = (...entries) => fs.writeFileSync(packed,archive(entries).bytes)
  const page = libraryPages.findGame(row,dir)
  t.after(page.close)
  page.handle({type:'paste',text:packed})
  write(wrong,{name:'Other.gb',data:rom})
  assert.equal((await press(page,'return')).kind,'paint')
  assert.match(page.model.warning,/Different game/)
  write(match,{...match,name:'Duplicate.gba'})
  assert.equal((await press(page,'return')).kind,'paint')
  assert.match(page.model.warning,/one matching game/)
  assert.equal(page.value,packed)
  write({...match,crc:0})
  await assert.rejects(locate(dir,game,packed,row),{code:'EZIP'})
  write(wrong,match)
  const bytes = fs.readFileSync(packed)
  const pending = locate(dir,game,packed,row)
  fs.renameSync(packed,packed+'.old')
  fs.writeFileSync(packed,bytes)
  await assert.rejects(pending,{code:'ESTALE'})
  assert.deepEqual(snapshot(dir),before)

  const stale = locate(dir,game,packed,row)
  await updateCatalog(dir,data => { data.entries[0].visibility++ })
  await assert.rejects(stale,{code:'ESTALE'})
  assert.equal(fs.existsSync(join(dir,'roms')),false)
  const selected = peekCatalog(dir).entries[0]
  const current = libraryPages.findGame(selected,dir)
  t.after(current.close)
  current.handle({type:'paste',text:packed})
  const result = await press(current,'return')
  assert.equal(result.selected,key)
  assert.equal(result.kind,'library')
  assert.deepEqual(fs.readFileSync(packed),bytes)
  fs.unlinkSync(packed)
  const reopened = await readCatalog(dir)
  const [linked] = reopened.entries
  assert.ok(isManagedCopy(dir,game,linked.path))
  assert.deepEqual(linked,{...selected,path:linked.path})
  assert.deepEqual(reopened.target,{key,order:1})
  const launch = await resolveLaunch({kind:'resume'},{root:dir,inspect:()=>({status:'ready'})})
  assert.equal(launch.screen,'ready')
  assert.deepEqual(launch.rom,rom)
  assert.deepEqual(snapshot(join(dir,'games')),saves)
})

test('v1 raw Locate rejects a link and a replacement while waiting for the catalog',async t => {
  const {dir,folder,put} = collection(t)
  const path = put('Game.gba')
  const game = readGba(path).identity
  const missing = join(folder,'Lost.gba')
  await updateCatalog(dir,data => { data.entries.push(libraryEntry(game,missing,1)) })
  const before = snapshot(dir)
  const link = join(folder,'Link.gba')
  fs.symlinkSync(path,link)
  await assert.rejects(locate(dir,game,link),{code:'ELOOP'})
  const lock = lockCatalog(dir)
  let pending
  try {
    pending = locate(dir,game,path)
    put('Game.gba',7)
  } finally { lock.close() }
  await assert.rejects(pending,{code:'ESTALE'})
  assert.deepEqual(snapshot(dir),before)
})

test('v1 raw Add follows the submitted parent and requires fresh approval if the game changes',async t => {
  const {dir,folder,put} = collection(t)
  fs.mkdirSync(join(folder,'actual','sub'),{recursive:true})
  fs.symlinkSync(join(folder,'actual','sub'),join(folder,'alias'))
  put('Town.gba',3)
  const file = put('actual/Town.gba',4)
  const page = libraryPages.addGameScreen({root:dir,cwd:folder})
  t.after(page.close)
  page.handle({type:'paste',text:'alias/../Town.gba'})
  const initial = await press(page,'return')
  assert.equal(initial.screen,'add-confirm')
  put('actual/Town.gba',5)
  const changed = await press(initial,'return')
  assert.equal(changed.screen,'add-confirm')
  assert.deepEqual(snapshot(dir),[])
  const {identity,rom} = readGba(file)
  assert.equal((await press(changed,'return')).selected,gameKey(identity))
  const [entry] = peekCatalog(dir).entries
  assert.deepEqual(fs.readFileSync(entry.path),rom)
  assert.deepEqual(fs.readFileSync(file),rom)
})

test('v1 Add rechecks its ZIP before a single confirmed copy and never links the archive',async t => {
  const {dir,folder} = collection(t)
  const path = join(folder,'Bundle.zip')
  const game = {name:'games/Town.gba',data:testRom(),method:8}
  const bytes = archive([game]).bytes
  const page = libraryPages.addGameScreen({root:dir,cwd:folder})
  t.after(page.close)
  const review = () => press(page,'return')
  fs.writeFileSync(path,archive([game,{...game,name:'Other.gba'}]).bytes)
  page.handle({type:'paste',text:'Bundle.zip'})
  assert.equal((await review()).kind,'paint')
  assert.match(page.model.warning,/one game/)
  fs.writeFileSync(path,bytes)
  const cancelled = await review()
  assert.equal(cancelled.screen,'add-confirm')
  assert.match(cancelled.model.title,/Town/)
  assert.equal((await cancel(cancelled)).kind,'library')
  const changed = await review()
  fs.renameSync(path,path+'.old')
  fs.writeFileSync(path,bytes)
  const retry = await press(changed,'return')
  assert.equal(retry.value,'Bundle.zip')
  assert.match(retry.warning,/changed/)
  assert.deepEqual(snapshot(dir),[])
  const confirm = await review()
  const pending = press(confirm,'return')
  assert.equal(press(confirm,'return'),pending)
  const result = await pending
  const [row] = (await readCatalog(dir)).entries
  assert.equal(result.selected,gameKey(row.game))
  assert.equal(row.title,'Town')
  assert.ok(isManagedCopy(dir,row.game,row.path))
  assert.deepEqual(fs.readFileSync(path),bytes)
  fs.unlinkSync(path)
  assert.deepEqual(fs.readFileSync(row.path),game.data)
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

test('an unused former sample stays absent without hiding a personal game with the same title', async t => {
  const {dir:root,put} = collection(t)
  const digest = 'cdcfdfdc9ebfa9df9e9a532741d0e5c2dce6c4b39e379cd25002d0fc8980f53c'
  const path = put('Riverbend.gba')
  const personal = readGba(path).identity
  await updateCatalog(root,data => {
    data.entries.push(libraryEntry({system:'gba',digest},join(root,'missing.gba'),1),
      libraryEntry(personal,path,1))
  })
  const before = snapshot(root)
  const visible = () => browse(peekCatalog(root),{root}).rows
  assert.deepEqual(visible().map(row => row.game),[personal])
  const request = {kind:'play',id:'gba:'+digest.slice(0,8)}
  const options = {root,inspect:() => ({status:'ready'})}
  assert.equal((await resolveLaunch(request,options)).screen,'library')
  assert.deepEqual(snapshot(root),before)
  fs.writeFileSync(join(root,digest+'.srm'),'keep')
  const saved = snapshot(root)
  const row = visible().find(row => row.game.digest === digest)
  assert.equal(row.label,'Riverbend')
  assert.equal(rowAction(row),'Locate')
  assert.equal((await resolveLaunch(request,options)).screen,'locate')
  assert.equal((await locate(root,row.game,path,row)).status,'mismatch')
  assert.deepEqual(snapshot(root),saved)
})

test('v1 can hide unlisted progress without creating a cartridge or accepting an old selection', async t => {
  const {dir:root} = collection(t)
  const digest = '02f94fb82f0e8c8dcbefe3e1189272619a52a32b98dc86d25ce424aa28a1331a'
  const session = lockGame({system:'gba',digest},root)
  try { initializeIndex(session) } finally { session.close() }
  assert.deepEqual(browse(peekCatalog(root),{root}).rows,[])
  const source = join(root,'games','gba',digest,'generations','old')
  fs.mkdirSync(source,{recursive:true,mode:0o700})
  fs.writeFileSync(join(source,'manifest.json'),'preserve me')
  const before = snapshot(root)
  const [row] = browse(peekCatalog(root),{root}).rows
  const list = async () => JSON.parse((await inspectCommand({kind:'list',json:true},{root})).out).games
  assert.deepEqual((await list()).map(game => game.title),['Night Circuit'])
  assert.equal(row.visibility,0)
  assert.equal(rowAction(row),'Locate')
  assert.deepEqual(snapshot(root),before)
  assert.deepEqual(await removeGame(root,row.game,row),{removed:true,deletedCopy:false})
  assert.deepEqual(await list(),[])
  await assert.rejects(removeGame(root,row.game,row),{code:'ESTALE'})
  assert.equal(peekCatalog(root).entries[0].hidden,true)
  assert.equal(fs.existsSync(join(root,'roms')),false)
  assert.equal(fs.readFileSync(join(source,'manifest.json'),'utf8'),'preserve me')
})

test('search and scroll handle 1000 entries and ignore late pictures',async t=>{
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
  assert.equal(page.model.total,1001)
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
  assert.equal(page.model.total,1001)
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
  const wrong=put('Town.gba',4)
  locatePage.handle({type:'paste',text:wrong})
  assert.equal((await press(locatePage,'return')).kind,'paint')
  assert.match(locatePage.model.warning,/Different game/)
  assert.equal(locatePage.value,wrong)
  assert.equal(peekCatalog(dir).entries[0].path,path)
  locatePage.handle({type:'paste',text:moved})
  assert.equal(locatePage.model.warning,undefined)
  assert.equal((await press(locatePage,'return')).selected,row.key)
  assert.equal(peekCatalog(dir).entries[0].path,moved)
  assert.deepEqual(snapshot(join(dir,'games')),before)
  fs.unlinkSync(join(dir,'games','gba',row.game.digest,'generations',second.id,'manifest.json'))
  assert.equal((await press(await show('Recover'),'return')).kind,'recovery')
})

import {additionTime, editCatalogV2, peekCatalogV2, updateCatalogV2} from '../../src/data/library/catalog.mjs'
import {convertCatalogV1ToV2, emptyCatalogV1, emptyCatalogV2, libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {consoleQuery, saveConsoleView} from '../../src/data/library/query.mjs'
import {writerLease} from '../../src/data/upgrade/lease.mjs'
import {libraryV2} from '../../src/ui/screens/library.mjs'

async function removalFixture(t) {
  const {dir,put} = collection(t)
  fs.chmodSync(dir,0o700)
  const original = put('A.gba')
  const rows = [{label:'A.gba',token:await inspectSelection(original)}]
  assert.equal((await previewImports(dir,rows).confirm()).status,'added')
  const catalog = () => peekCatalogV2(dir)
  const remove = row => withCatalogWriter(dir,lease => removeGameV2(lease,row,{confirmed:true}))
  return {dir,catalog,original,remove}
}

test('removing A10 suppresses delayed 9, admits reserved B11 and leaves unrelated targets alone', async t => {
  const {dir,catalog,remove,original} = await removalFixture(t)
  await withCatalogWriter(dir,async lease => {
    await editCatalogV2(lease,data => {
      data.nextOrder = 9
      for (const letter of ['b','c']) {
        const game = {system:'gba',digest:checksum(letter)}
        data.entries.push(libraryEntryV2(game,'/'+letter+'.gba',data.revision+1,{ordinal:data.entries.length+1}))
      }
    })
    const [a,b,c] = catalog().entries
    const reserve = (lock,row) => reserveOrderV2(lease,lock,{path:row.path,direct:false})
    const {sessions} = lease.claim({games:[b.game,c.game]})
    const slow = sessions.get(gameKey(c.game)), next = sessions.get(gameKey(b.game))
    const nine = await reserve(slow,c)
    const current = lockGame(a.game,lease.dir,lease)
    try {
      const ticket = await reserve(current,a)
      await recordActivityV2(lease,current,ticket,100)
    } finally { current.close() }
    const eleven = await reserve(next,b)
    assert.deepEqual(catalog().target,{key:gameKey(a.game),order:10})
    await assert.rejects(remove(a),{code:'ESTALE'})
    assert.equal((await remove(catalog().entries[0])).deletedCopy,true)
    assert.equal(fs.existsSync(a.path),false)
    assert.equal(checksum(fs.readFileSync(original)),a.game.digest)
    assert.equal(catalog().cleared,10)
    assert.equal(catalog().target,null)
    assert.equal((await recordActivityV2(lease,slow,nine,101)).status,'recorded')
    assert.equal(catalog().target,null)
    await recordActivityV2(lease,next,eleven,102)
  })
  const [,b,c] = catalog().entries
  await remove(c)
  assert.deepEqual(catalog().target,{key:gameKey(b.game),order:11})
  assert.equal(catalog().cleared,10)
})

test('removal refuses either busy lock before changing the catalog or touching the copy', async t => {
  const {dir,catalog,remove} = await removalFixture(t)
  const before = catalog(), [row] = before.entries
  const stamp = fs.statSync(row.path,{bigint:true})
  await withCatalogWriter(dir,async lease => {
    for (const name of ['game','catalog']) {
      const lock = name === 'game' ? lockGame(row.game,lease.dir,lease) : lockGuard(lease,'catalog')
      try { await assert.rejects(remove(row),{code:'EBUSY',...(name === 'catalog' && {lock:name})}) }
      finally { lock.close() }
      assert.deepEqual(catalog(),before)
      assert.equal(fs.statSync(row.path,{bigint:true}).ctimeNs,stamp.ctimeNs)
    }
  })
})

for (const reason of ['changed bytes','new inode','legacy copy']) {
  test('removal hides but retains a private file with '+reason, async t => {
    const {dir,catalog,remove} = await removalFixture(t)
    const {path} = catalog().entries[0]
    if (reason === 'legacy copy') await withCatalogWriter(dir,lease => editCatalogV2(lease,data => {
      data.entries[0].managedCopy = data.entries[0].importId = null
    }))
    else if (reason === 'new inode') {
      fs.writeFileSync(path+'.new',fs.readFileSync(path),{mode:0o600})
      fs.renameSync(path+'.new',path)
    } else {
      const bytes = fs.readFileSync(path)
      bytes[30000] ^= 1
      fs.writeFileSync(path,bytes)
    }
    const [row] = catalog().entries
    const bytes = fs.readFileSync(path)
    assert.deepEqual(await remove(row),{removed:true,deletedCopy:false,retainedCopy:true})
    const [hidden] = catalog().entries
    assert.ok(hidden.hidden)
    assert.equal(hidden.managedCopy,null)
    assert.equal(hidden.importId,null)
    await assert.rejects(remove(row),{code:'ESTALE'})
    assert.deepEqual(fs.readFileSync(path),bytes)
  })
}

test('v2 orders by launch, addition or folded title, then full key, preserving undated ordinals', () => {
  const entries = ['Zed', 'Ｂeta', 'beta', 'Alpha', 'Moss', 'Aster'].map((title, i) =>
    libraryEntry({system:'gba', digest:String(i).repeat(64)}, '/games/' + title + '.gba', 1))
  entries[0].activity = {order:2, playedAt:1}
  entries[3].activity = {order:1, playedAt:2}
  const catalog = convertCatalogV1ToV2({...emptyCatalogV1(), revision:1, nextOrder:3, entries})
  const [zed, beta, other, alpha, moss, aster] = catalog.entries
  assert.equal(additionTime(zed, 9), null)
  for (const row of [beta, other, aster]) row.addedAt = additionTime(null, 5)
  moss.addedAt = 0
  catalog.entries.reverse()
  const query = consoleQuery(catalog, 'gba')
  const order = sort => query({sort}).rows.map(row => row.ordinal)
  assert.deepEqual(order(), [1,4,6,2,3,5])
  assert.deepEqual(order('alphabetical'), [4,6,2,3,5,1])
  assert.deepEqual(order('recently-added'), [6,2,3,5,4,1])
  assert.equal(additionTime(beta, 8), 5)
  alpha.hidden = true
  assert.equal(consoleQuery(catalog, 'gba')({selectedKey:gameKey(alpha.game), previousIndex:1}).index, 1)
  alpha.addedAt = additionTime(alpha, 9)
  alpha.hidden = false
  assert.equal(consoleQuery(catalog, 'gba')({sort:'recently-added'}).rows[0].key, gameKey(alpha.game))
  const page = libraryV2({system:'gba', query, rememberView:assert.fail})
  for (const item of page.model.items.slice(3,5)) assert.match(item.label, /gba:/)
})

test('v2 filters a thousand games in place without probing paths or shortening IDs', t => {
  const catalog = emptyCatalogV2()
  catalog.entries = Array.from({length:1000}, (_, i) => {
    const digest = ('c0ffee00' + i.toString(16).padStart(3,'0')).padEnd(64,'a')
    return libraryEntryV2({system:'gba', digest}, '/missing/Game ' + i + '.gba', 1, {ordinal:i+1, addedAt:i})
  })
  const hidden = {...catalog.entries[0], hidden:true, ordinal:1001,
    game:{system:'gba', digest:'c0ffee00000'.padEnd(64,'b')}}
  catalog.entries.push(hidden)
  const before = structuredClone(catalog)
  const probes = ['readdirSync','realpathSync','lstatSync','readFileSync'].map(name => t.mock.method(fs, name, assert.fail))
  const query = consoleQuery(catalog, 'gba')
  const sort = 'recently-added'
  const all = query({sort}).rows
  const matches = query({sort, search:' ＧaMe 99 '}).rows
  const one = query({sort, search:'Game 0'}).rows
  const byId = query({sort, search:'GBA:C0FFEE00000'})
  for (const probe of probes) {
    probe.mock.restore()
    assert.equal(probe.mock.callCount(), 0)
  }
  assert.equal(all.length, 1000)
  assert.equal(new Set(all.map(row => row.id)).size, 1000)
  assert.deepEqual(matches.map(row => row.addedAt), [999,998,997,996,995,994,993,992,991,990,99])
  assert.deepEqual(one.map(row => row.id), ['gba:c0ffee00000'])
  assert.equal(byId.selectedKey, all.at(-1).key)
  assert.deepEqual(catalog, before)
})

test('v2 persists each console view across restart without saving search or changing activity', async t => {
  const {dir} = storageFixture(t)
  const registry = new Set(['gba','gbc'])
  const initial = await updateCatalogV2(dir, data => {
    data.entries = Array.from({length:60}, (_, i) => {
      const system = i < 30 ? 'gba' : 'gbc'
      const game = {system, digest:checksum('title' + i % 30)}
      return libraryEntryV2(game, '/missing/Title ' + i % 30 + '.' + system, 1, {ordinal:i+1, addedAt:i})
    })
    data.entries[0].activity = {order:2, playedAt:9}
    data.target = {order:2, key:gameKey(data.entries[0].game)}
    data.nextOrder = 3
    data.cleared = 1
    data.lastPlayableSystem = 'gba'
  })
  assert.throws(() => consoleQuery(initial, 'nes'), {code:'EUNSUPPORTED'})
  if (expectedSystems.includes('gbc')) {
    const {rows} = consoleQuery(initial, 'gbc')()
    assert.equal(rows.length, 30)
    assert.ok(rows.every(row => row.game.system === 'gbc'))
  } else assert.throws(() => consoleQuery(initial, 'gbc'), {code:'EUNSUPPORTED'})
  // A prepared test guard keeps this parallel suite independent of old player detection.
  fs.chmodSync(join(dir,'catalog.lock'), 0o400)
  for (const name of ['upgrade.lock','format.json']) fs.writeFileSync(join(dir,name), 'fixture', {mode:0o600})
  const lease = await writerLease(dir, {verify:root => fs.readFileSync(join(root,'format.json'),'utf8') === 'fixture'})
  t.after(() => lease.close())
  const open = system => libraryV2({system, query:consoleQuery(peekCatalogV2(dir), system, {registry}),
    rememberView:view => saveConsoleView(lease, system, view, {registry})})
  const gba = open('gba'), gbc = open('gbc')
  await press(gba, 's')
  assert.deepEqual(gba.model.items.map(item => item.label), ['Last played','Recently added','A to Z'])
  await press(gba, 'down')
  await press(gba, 'return')
  assert.equal(gba.selected, initial.target.key)
  assert.equal(gba.model.selected, 29)
  assert.equal(peekCatalogV2(dir).views.gba.sort, 'recently-added')
  await press(gba, 'up')
  gba.painted({visible:true, accepts:true, top:23, count:7})
  await press(gba, '/')
  await press(gba, 's')
  assert.equal(gba.owner, 'field')
  assert.equal(gba.selected, null)
  assert.equal(gba.model.total, 0)
  gba.painted({visible:true, accepts:true, top:0, count:0})
  await cancel(gba)
  assert.equal(gba.selected, gameKey(initial.entries[1].game))
  assert.equal(gba.model.top, 23)
  await cancel(gba)
  await press(gbc, 's')
  await press(gbc, 'down')
  await cancel(gbc)
  assert.equal(gbc.model.kickerRight, 'Last played')
  await press(gbc, 's')
  await press(gbc, 'end')
  await press(gbc, 'return')
  await press(gbc, '/')
  await gbc.handle({type:'paste', text:'Title 17'})
  assert.equal(gbc.selected, gameKey(initial.entries[47].game))
  await cancel(gbc)
  await cancel(gbc)
  const saved = peekCatalogV2(dir)
  assert.deepEqual(saved.views, {
    gba:{sort:'recently-added', selectedKey:gba.selected, scroll:23},
    gbc:{sort:'alphabetical', selectedKey:gbc.selected, scroll:6}
  })
  for (const system of registry) {
    const page = open(system)
    assert.equal(page.model.kickerRight, system === 'gba' ? 'Recently added' : 'A to Z')
    assert.equal(page.selected, saved.views[system].selectedKey)
    assert.equal(page.model.top, saved.views[system].scroll)
    assert.equal(page.model.total, 30)
    assert.equal(page.owner, 'menu')
    await page.remember()
  }
  assert.deepEqual(peekCatalogV2(dir), saved)
  for (const field of ['entries','target','lastPlayableSystem','nextOrder','cleared'])
    assert.deepEqual(saved[field], initial[field])
  await editCatalogV2(lease, data => { data.entries[1].hidden = true })
  await assert.rejects(saveConsoleView(lease, 'gba', saved.views.gba), {code:'ESTALE'})
  const next = open('gba').selected
  assert.ok(next && next !== gba.selected)
})

function viewCatalog(titles = ['Alpha','Beta']) {
  const catalog = emptyCatalogV2()
  catalog.entries = titles.map((title, i) => libraryEntryV2({system:'gba', digest:checksum(title)},
    '/missing/' + title + '.gba', 1, {ordinal:i+1}))
  return catalog
}

test('v2 skips the writer on empty, untouched and already saved views', async () => {
  const writes = []
  const open = catalog => libraryV2({system:'gba', query:consoleQuery(catalog, 'gba'),
    rememberView(view) { writes.push(view); catalog.views.gba = view }})
  assert.equal((await cancel(open(emptyCatalogV2()))).kind, 'console')
  const catalog = viewCatalog()
  await cancel(open(catalog))
  catalog.views.gba = {sort:'last-played', selectedKey:gameKey(catalog.entries[1].game), scroll:1}
  const stale = open(catalog), active = open(catalog)
  stale.painted({visible:true, accepts:true, top:0, count:2})
  await press(active, 'up')
  await press(active, 's')
  await press(active, 'down')
  await press(active, 'return')
  assert.equal(writes.length, 1)
  await cancel(active)
  await cancel(stale)
  await open(catalog).remember()
  assert.deepEqual(writes, [{sort:'recently-added', selectedKey:gameKey(catalog.entries[0].game), scroll:0}])
})

test('v2 keeps the last search selection and original scroll across empty results', async () => {
  const catalog = viewCatalog(['Able','Alpha','Beta','Gamma'])
  const beta = gameKey(catalog.entries[2].game)
  const writes = []
  const page = libraryV2({system:'gba', query:consoleQuery(catalog, 'gba'),
    selected:gameKey(catalog.entries[1].game), rememberView:view => writes.push(view)})
  page.painted({visible:true, accepts:true, top:1, count:2})
  await press(page, '/')
  await press(page, 'down')
  assert.equal(page.selected, beta)
  await press(page, 'z')
  assert.equal(page.selected, null)
  page.painted({visible:true, accepts:true, top:0, count:0})
  await page.remember()
  await press(page, 'backspace')
  assert.equal(page.selected, beta)
  assert.equal(page.model.top, 1)
  await cancel(page)
  assert.equal(page.selected, beta)
  assert.equal(page.model.top, 1)
  await cancel(page)
  assert.deepEqual(writes, [{sort:'last-played', selectedKey:beta, scroll:1}])
})

test('v2 shows a failed view save before leaving and allows retry or Escape', async () => {
  const query = consoleQuery(viewCatalog(), 'gba')
  for (const action of ['escape','retry','add']) {
    let attempts = 0
    const page = libraryV2({system:'gba', query, rememberView() {
      if (++attempts === 1) throw Error('busy')
    }})
    await press(page, 'down')
    const result = action === 'add' ? await press(page, 'a') : await cancel(page)
    assert.equal(result.kind, 'paint')
    const screen = layout(page.model, {columns:80, rows:24})
    assert.match(screen.plain.join(' '), /Library view could not be saved/)
    assert.deepEqual(page.model.footer, [
      {name:'select', key:'Enter', label:'Retry'}, {name:'back', key:'Esc', label:'Leave anyway'}
    ])
    assert.equal(await press(page, 'a'), undefined)
    if (action !== 'escape') {
      await press(page, 'return')
      assert.equal(page.model.warning, undefined)
    }
    if (action === 'add') assert.deepEqual(await press(page, 'a'), {kind:'add', system:'gba'})
    else assert.equal((await cancel(page)).kind, 'console')
    assert.equal(attempts, action === 'escape' ? 1 : 2)
  }
})
