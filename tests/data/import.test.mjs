import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {crc32} from 'node:zlib'
import {basename, dirname, join} from 'node:path'
import test from 'node:test'
import {directSelection, previewFiles} from '../../src/app/selection.mjs'
import {launchPagesV2} from '../../src/app/library.mjs'
import {recordOpenV2} from '../../src/data/storage/activity.mjs'
import {checksum,filenames} from '../../src/contracts/records.mjs'
import {locateGameV2, removeGameV2, reserveOrderV2, recordActivityV2} from '../../src/data/library/activity.mjs'
import {lockGame, lockGuard} from '../../src/data/lock.mjs'
import {gameKey, libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {editCatalogV2, peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {previewImports,withCatalogWriter} from '../../src/app/reconcile.mjs'
import {managedRomPath, verifyManagedOwnership} from '../../src/data/library/managed.mjs'
import {cancelSelection, chooseSelection, confirmSelection,
  inspectSelection, takeArchive} from '../../src/data/library/selection.mjs'
import {prepareGenerationV2} from '../../src/data/storage/generation.mjs'
import {initializeIndexV2, publishIndexV2} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'
import {verifiedProgress} from '../../src/data/preview.mjs'
import {inventoryTree} from '../../src/data/upgrade/inventory.mjs'
import {openCurrentWriter} from '../../src/data/upgrade/replay.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {candidateBuild} from '../../src/systems/mgba/compat.mjs'
import {gb} from '../../src/systems/gb-profile.mjs'
import {gba, systemProfile} from '../../src/systems/profile.mjs'
import {createRegistry, gbaDescriptor, nesTrial} from '../../src/systems/registry.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {archive} from '../fixtures/archive.mjs'
import {nesRom} from '../fixtures/cartridges.mjs'
import {simulated, testRegistry} from '../fixtures/console.mjs'
import {keypadRom} from '../fixtures/keypad.mjs'
import {capture,savedMoment} from '../fixtures/records.mjs'
import {snapshot, storageFixture} from '../fixtures/storage.mjs'

const rom = testRom()
const game = {name: 'sub/demo.GBA', data: rom, method: 8, descriptor: 'signed'}
const other = {name: 'second.SiM', data: simulated.probe('fixture.sim').rom}
const metadata = [{name: 'sub/'}, {name: 'sub/._demo.GBA'}, {name: '__MACOSX/extra.gba'}, {name: 'notes'}]
const interactive = {interactive: true}
const stale = {code: 'ESTALE'}

function fixture(t) {
  const {root, dir, env} = storageFixture(t)
  function put(name, bytes) {
    const path = join(root, name)
    fs.writeFileSync(path, bytes)
    return path
  }
  return {dir: fs.realpathSync(dir), env, put,
    zip: entries => put('games.ZiP', archive(entries).bytes), snapshot: () => snapshot(root)}
}

test('NES MMC3 raw and ZIP imports confirm the same exact cartridge', async t => {
  const {put, zip, snapshot} = fixture(t)
  const registry = createRegistry([nesTrial])
  const data = nesRom({mmc3:true})
  assert.equal(data.length,393232)
  assert.equal(data.subarray(0,16).toString('hex'),'4e45531a101040000000000000000000')
  const file = put('Probe.nes',data)
  const {identity} = nesTrial.profile.probe(file)
  const entry = {name:'Probe.nes',data,method:8}
  const packed = zip([entry])
  const before = snapshot()
  for (const path of [file,packed]) {
    const ready = await inspectSelection(path,{registry,system:'nes'})
    assert.deepEqual(ready.game,identity)
    assert.deepEqual((await confirmSelection(ready)).rom,data)
  }
  assert.deepEqual(snapshot(),before)
  await assert.rejects(inspectSelection(zip([{...entry,crc:0}]),{registry}),{code:'EZIP'})
  for (const invalid of [data.subarray(0,-1),Buffer.concat([data,Buffer.alloc(1)])])
    for (const path of [put(entry.name,invalid),zip([{...entry,data:invalid}])])
      await assert.rejects(inspectSelection(path,{registry}),{code:'EIO'})
})

test('Add explains wrong consoles and unsupported NES mappers without accepting damaged files', async t => {
  const {dir, put, zip} = fixture(t)
  const registry = createRegistry([gbaDescriptor,nesTrial])
  async function reject(path, pattern) {
    const result = await previewFiles({root:dir,path,input:path,registry,system:'nes'})
    assert.equal(result.kind,'edit')
    assert.equal(result.value,path)
    assert.match(result.warning,pattern)
    assert.deepEqual(fs.readdirSync(dir),[])
  }
  await reject(put('Wrong.gba',rom), /Different console.*Game Boy Advance/)
  await reject(zip([game]), /Different console.*Game Boy Advance/)
  for (const flags of [0x10,0x42,0x44]) {
    const data = Buffer.concat([nesRom({mmc3:true}),Buffer.alloc(flags & 4 ? 512 : 0)])
    data[6] = flags
    for (const path of [put('Demo.nes',data),zip([{name:'Demo.nes',data,method:8}])])
      await reject(path,flags === 0x10 ? /mapper 1.*mapper 0 or 4/ : /mapper 4 layout/)
  }
  for (const banks of [1,16,64]) {
    const data = Buffer.alloc(16+banks*16384)
    data.set([0x4e,0x45,0x53,0x1a,banks,0,0x40])
    const entry = {name:'Demo.nes',data,method:8}
    for (const path of [put(entry.name,data),zip([entry])]) {
      await reject(path,/mapper 4.*mapper 0/)
      await assert.rejects(inspectSelection(path,{registry,system:'nes'}))
    }
    await reject(zip([{...entry,crc:0}]),/Invalid ZIP/)
    await reject(zip([{...entry,size:32*1024*1024}]),/Invalid ZIP/)
    data[4]++
    for (const path of [put(entry.name,data),zip([entry])])
      await reject(path,/valid header|Invalid ZIP/)
  }
})

test('plain and single ZIP selections expose only immutable descriptions until confirmation', async t => {
  const {put, zip, snapshot} = fixture(t)
  const plain = put('Cafe\u0301\u202e\n.GBA', rom)
  const packed = zip([...metadata, game, other])
  const before = snapshot()
  const open = t.mock.method(fs, 'openSync')
  for (const [path, name, archive] of [[plain, 'Café.GBA', false], [packed, game.name, true]]) {
    const ready = await inspectSelection(path)
    assert.deepEqual(ready, {kind: 'ready', path, game: gba.identify(rom), bytes: rom.length,
      name, consoleName: gba.name, archive})
    assert.ok(Object.isFrozen(ready) && Object.isFrozen(ready.game))
    await assert.rejects(confirmSelection({...ready}), stale)
    const first = confirmSelection(ready)
    await assert.rejects(confirmSelection(ready), stale)
    assert.deepEqual(await first, {...ready, rom})
    assert.equal(cancelSelection(ready), false)
  }
  for (const {arguments: [, flags], result} of open.mock.calls) {
    assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
    assert.throws(() => fs.fstatSync(result), {code: 'EBADF'})
  }
  assert.deepEqual(snapshot(), before)
})

test('empty, unsupported and wrong-console selections give only eligible formats without writes', async t => {
  const {put, zip, snapshot} = fixture(t)
  const disabled = [
    ...['gb', 'gbc'].filter(id => !expectedSystems.includes(id)).map(id => 'title.' + id),
    'title.nes', 'title.sim', 'title.gba.txt'
  ]
  const files = disabled.map(name => put(name, rom))
  const empty = put('empty.zip', archive([]).bytes)
  const ignored = zip([...metadata, ...disabled.map(name => ({name, data: rom}))])
  const plain = put('demo.gba', rom)
  const single = put('one.zip', archive([game]).bytes)
  const before = snapshot()
  const formats = expectedSystems.map(id => '.' + id).join(' or ')
  const unsupported = {code: 'EUNSUPPORTED',
    message: 'No supported game found. Choose a ' + formats + ' file or a .zip containing one.'}
  for (const path of [...files, empty, ignored]) {
    await assert.rejects(inspectSelection(path), unsupported)
    await assert.rejects(inspectSelection(path, interactive), unsupported)
  }
  await assert.rejects(inspectSelection(empty, {registry: testRegistry}),
    {code: 'EUNSUPPORTED', message: /[.]gba or [.]sim.*[.]zip/})
  const wrongGb = expectedSystems.includes('gb')
    ? {code: 'EUNSUPPORTED', message: 'No supported game found. Choose a .gb file or a .zip containing one.'}
    : unsupported
  for (const path of [plain, single]) {
    await assert.rejects(inspectSelection(path, {system: 'nes'}), unsupported)
    await assert.rejects(inspectSelection(path, {system: 'gb'}), wrongGb)
    await assert.rejects(inspectSelection(path, {system: '\x1b[2J\n'}), unsupported)
    await assert.rejects(inspectSelection(path, {registry: testRegistry, system: simulated.id}),
      {code: 'EUNSUPPORTED', message: 'No supported game found. Choose a .sim file or a .zip containing one.'})
  }
  assert.deepEqual(snapshot(), before)
})

test('direct opens use all enabled profiles and a console filter can resolve the same ZIP', async t => {
  const {put, zip} = fixture(t)
  const path = zip([game, other])
  const registry = testRegistry
  await assert.rejects(inspectSelection(path, {registry}), {code: 'EAMBIGUOUS', message: /interactive.*choose/i})
  for (const file of [put(other.name, other.data), path]) {
    const ready = await inspectSelection(file, {registry, system: simulated.id})
    assert.deepEqual(ready, {kind: 'ready', path: file, name: other.name, bytes: other.data.length,
      consoleName: simulated.name, game: simulated.identify(other.data), archive: file === path})
    assert.deepEqual((await confirmSelection(ready)).rom, other.data)
  }
  const chooser = await inspectSelection(path, {registry, interactive: true})
  assert.deepEqual(chooser.choices.map(item => item.system), [gba.id, simulated.id])
  const ready = await chooseSelection(chooser, 1)
  assert.deepEqual((await confirmSelection(ready)).rom, other.data)
})

test('the picker uses the original central index and validates only the selected payload', async t => {
  const {zip, snapshot} = fixture(t)
  const path = zip([{name: 'notes'}, {name: 'bad.gba', data: rom, crc: 0}, other, game])
  const before = snapshot()
  await assert.rejects(inspectSelection(path), {code: 'EAMBIGUOUS', message: /interactive.*choose/i})
  const chooser = await inspectSelection(path, interactive)
  assert.deepEqual(chooser, {kind: 'choose', path, archive: true, choices: [
    {name: 'bad.gba', index: 1, system: gba.id, consoleName: gba.name},
    {name: game.name, index: 3, system: gba.id, consoleName: gba.name}
  ]})
  assert.ok(Object.isFrozen(chooser) && Object.isFrozen(chooser.choices) && chooser.choices.every(Object.isFrozen))
  await assert.rejects(chooseSelection({...chooser}, 3), stale)
  const first = chooseSelection(chooser, 3)
  await assert.rejects(chooseSelection(chooser, 1), stale)
  const ready = await first
  assert.equal(ready.name, game.name)
  assert.deepEqual((await confirmSelection(ready)).rom, rom)
  for (const index of [0, 2, '3', 1]) {
    const next = await inspectSelection(path, interactive)
    await assert.rejects(chooseSelection(next, index), {code: index === 1 ? 'EZIP' : 'EINVAL'})
    await assert.rejects(chooseSelection(next, 3), stale)
  }
  assert.deepEqual(snapshot(), before)
})

test('cancel and abort consume only the current decision and never publish a game', async t => {
  const {put, zip, snapshot} = fixture(t)
  const path = zip([game, {...game, name: 'copy.gba'}])
  const plain = put('demo.gba', rom)
  const before = snapshot()
  const signal = AbortSignal.abort('private\nreason')
  const aborted = {name: 'AbortError', message: 'Selection cancelled.'}
  await assert.rejects(inspectSelection(path, {signal}), aborted)
  const choose = () => inspectSelection(path, interactive)
  for (const [inspect, decide] of [
    [choose, (token, options) => chooseSelection(token, 0, options)],
    [() => inspectSelection(plain), confirmSelection],
    [async () => chooseSelection(await choose(), 1), confirmSelection]
  ]) {
    const first = await inspect(), second = await inspect()
    assert.equal(cancelSelection({...first}), false)
    assert.equal(cancelSelection(first), true)
    assert.equal(cancelSelection(first), false)
    await assert.rejects(decide(first), stale)
    await assert.rejects(decide(second, {signal}), aborted)
    await assert.rejects(decide(second), stale)
  }
  const controller = new AbortController()
  const pending = chooseSelection(await choose(), 0, {signal: controller.signal})
  controller.abort(null)
  await assert.rejects(pending, aborted)
  assert.deepEqual(snapshot(), before)
})

test('replacement by identical bytes invalidates each pending stage', async t => {
  const {put, zip, snapshot} = fixture(t)
  const plain = put('demo.gba', rom)
  const path = zip([game, {...game, name: 'copy.gba'}])
  const chooser = await inspectSelection(path, interactive)
  const ready = await chooseSelection(await inspectSelection(path, interactive), 0)
  const linked = await inspectSelection(plain)
  fs.renameSync(put('new.zip', fs.readFileSync(path)), path)
  fs.renameSync(put('new.gba', rom), plain)
  const before = snapshot()
  await assert.rejects(chooseSelection(chooser, 0), stale)
  await assert.rejects(confirmSelection(ready), stale)
  await assert.rejects(confirmSelection(linked), stale)
  assert.deepEqual(snapshot(), before)
})

test('stale raw and ZIP confirmations leave an unprepared library untouched', async t => {
  const {dir,put,zip} = fixture(t)
  const root = join(dir,'new')
  for (const path of [put('demo.gba',rom),zip([game])]) {
    const token = await inspectSelection(path,{system:'gba'})
    let probes = 0
    const preview = previewImports(root,[{label:token.name,token}],{inspect() { probes++; return {status:'ready'} }})
    fs.renameSync(put('replacement',fs.readFileSync(path)),path)
    assert.equal((await preview.confirm()).status,'failed')
    assert.equal(probes,0)
    assert.equal(fs.existsSync(root),false)
  }
})

test('a fresh valid archive payload still has to match the inspected game digest', async t => {
  const {zip} = fixture(t)
  const entry = {name: game.name, data: rom}
  const ready = await inspectSelection(zip([entry]))
  const data = Buffer.from(rom)
  data[data.length - 1] ^= 1
  const {bytes} = archive([{...entry, data}])
  t.mock.method(fs, 'readSync', (_, buffer, at, count, offset) => bytes.copy(buffer, at, offset, offset + count))
  await assert.rejects(confirmSelection(ready), {code: 'EIDENTITY'})
  await assert.rejects(confirmSelection(ready), stale)
})

test('invalid games and arbitrary read errors cannot inject paths or terminal text into guidance', async t => {
  const {put, zip, snapshot} = fixture(t)
  const path = put('private\x1b[2J.gba', rom)
  const invalid = zip([{name: 'invalid.gba', data: Buffer.alloc(rom.length)}])
  const before = snapshot()
  await assert.rejects(inspectSelection(invalid), /valid game/)
  for (const cause of [null, 'private', {get code() { throw Error('private') }},
    {code: '__proto__'}, Object.assign(Error(path), {code: 'EACCES'})]) {
    t.mock.method(fs, 'readSync', () => { throw cause }, {times: 1})
    await assert.rejects(inspectSelection(path), error => {
      assert.ok(['EIO', 'EACCES'].includes(error.code))
      assert.doesNotMatch(error.message, /private|\p{Cc}/u)
      return true
    })
  }
  assert.deepEqual(snapshot(), before)
})

async function prepared(t) {
  const f = fixture(t)
  fs.chmodSync(f.dir, 0o700)
  const lease = await openCurrentWriter(f.dir)
  t.after(() => lease.close())
  return {...f, lease}
}

async function candidate(path) {
  return {label: basename(path), token: await inspectSelection(path)}
}

test('Locate accepts only the selected game and leaves a damaged private copy intact', async t => {
  const {dir,put} = await prepared(t)
  const path = put('Full name.gba',rom)
  const other = put('Other.gba',keypadRom())
  const {selected} = await previewImports(dir,[await candidate(path)]).confirm()
  const row = () => peekCatalogV2(dir).entries[0]
  const first = row()
  const link = () => withCatalogWriter(dir,lease => locateGameV2(lease,first,path))
  await link()
  assert.deepEqual(row(),first)
  fs.writeFileSync(first.path,'changed')
  const before = inventoryTree(dir)
  const pages = launchPagesV2({settingsMenu:assert.fail})
  const locate = pages.findGame(first,dir)
  t.after(() => locate.close())
  await locate.ready
  assert.equal(locate.model.title,'Locate game')
  async function enter(file) {
    await locate.handle({type:'paste',text:'"'+file+'"'})
    return locate.handle({type:'ui',key:{name:'return'}})
  }
  await enter(other)
  assert.match(locate.model.warning,/Different game/)
  assert.deepEqual(inventoryTree(dir),before)
  const result = await enter(dir + '/../' + basename(path))
  assert.equal(result.selected,selected)
  assert.equal(result.kind,'library')
  assert.deepEqual(row(),{...first,path:fs.realpathSync.native(path),managedCopy:null,importId:null})
  assert.equal(fs.readFileSync(first.path,'utf8'),'changed')
  await assert.rejects(link(),stale)
  await withCatalogWriter(dir,lease => removeGameV2(lease,row(),{confirmed:true}))
  assert.deepEqual(fs.readFileSync(path),rom)
})

test('Locate rechecks the source after inspecting a damaged managed copy', async t => {
  const {dir,put} = await prepared(t)
  const path = put('Original.gba',rom)
  await previewImports(dir,[await candidate(path)]).confirm()
  const row = peekCatalogV2(dir).entries[0]
  fs.writeFileSync(row.path,keypadRom())
  const read = fs.readSync
  let swapped = false
  t.mock.method(fs,'readSync',(fd,...args) => {
    const n = read(fd,...args)
    if (!swapped && String(fs.fstatSync(fd,{bigint:true}).ino) === row.managedCopy.inode) {
      swapped = true
      fs.writeFileSync(path,keypadRom())
    }
    return n
  })
  await assert.rejects(withCatalogWriter(dir,lease => locateGameV2(lease,row,path)),stale)
  assert.equal(swapped,true)
  assert.deepEqual(peekCatalogV2(dir).entries[0],row)
})

test('removal holds the game through the durable hide and keeps a file swapped during verification', async t => {
  const {dir,put,lease} = await prepared(t)
  const path = put('Original.gba',rom)
  await previewImports(dir,[await candidate(path)]).confirm()
  const row = peekCatalogV2(dir).entries[0]
  const {inode} = row.managedCopy
  const read = fs.readSync
  let swapped = false
  const hook = t.mock.method(fs,'readSync',(fd,...args) => {
    const count = read(fd,...args)
    if (!swapped && String(fs.fstatSync(fd,{bigint:true}).ino) === inode) {
      assert.equal(peekCatalogV2(dir).entries[0].hidden,true)
      assert.throws(() => lockGame(row.game,dir,lease),{code:'EBUSY'})
      fs.writeFileSync(row.path+'.new',rom,{mode:0o600})
      fs.renameSync(row.path+'.new',row.path)
      swapped = true
    }
    return count
  })
  const result = await withCatalogWriter(dir,owner => removeGameV2(owner,row,{confirmed:true}))
  hook.mock.restore()
  assert.ok(swapped)
  assert.deepEqual(result,{removed:true,deletedCopy:false,retainedCopy:true})
  assert.deepEqual(fs.readFileSync(row.path),rom)
  assert.equal((await previewImports(dir,[await candidate(path)]).confirm()).status,'added')
  assert.equal(peekCatalogV2(dir).entries[0].managedCopy,null)
})

async function savedImport(t) {
  const {dir,put,zip} = await prepared(t)
  const path = put('Original.gba',rom)
  const add = async () => previewImports(dir,[await candidate(path)]).confirm()
  const {selected:key} = await add()
  const row = () => peekCatalogV2(dir).entries[0]
  const {game} = row()
  await withCatalogWriter(dir,async lease => {
    const lock = lease.claim({games:[game]}).sessions.get(key)
    const ticket = await reserveOrderV2(lease,lock,{path:row().path,direct:false,fresh:true})
    const initial = {...savedMoment(candidateBuild,1,{clock:true}),game}
    initial.payloads.state.writeUInt32LE(crc32(rom),8)
    initial.payloads.frame.fill(255)
    recordOpenV2(lock,ticket,{path:row().path,playedAt:10,initial},positionReader(candidateBuild))
    assert.equal((await recordActivityV2(lease,lock,ticket,10)).status,'target')
  })
  return {dir,zip,path,add,key,row,session:join(dir,'games',key)}
}

// Also run inside the registered Windows driver with its original checkpoint.
async function repairFromZip(root,selected,zip,key,rom) {
  const result = await withCatalogWriter(root,lease => locateGameV2(lease,selected,zip))
  assert.deepEqual(result,{status:'located',key})
  fs.renameSync(zip,zip+'.away')
  const catalog = await withCatalogWriter(root,lease => {
    lease.claim({games:[selected.game]})
    return peekCatalogV2(root)
  })
  const [row] = catalog.entries
  assert.notEqual(row.importId,selected.importId)
  assert.deepEqual(row,{...selected,importId:row.importId,managedCopy:row.managedCopy})
  assert.equal(verifyManagedOwnership(root,row).verified,true)
  assert.deepEqual(fs.readFileSync(row.path),rom)
  assert.equal(verifiedProgress(root,row),true)
  fs.renameSync(zip+'.away',zip)
  return catalog
}

test('ZIP Locate repairs only one exact match and reopens with the same progress', async t => {
  const {dir,zip,key,row,session} = await savedImport(t)
  const selected = row()
  const locate = entries => withCatalogWriter(dir,lease => locateGameV2(lease,selected,zip(entries)))
  const before = snapshot(dir)
  assert.deepEqual(await locate([game]),{status:'located',key})
  assert.deepEqual(snapshot(dir),before)

  fs.renameSync(selected.path,selected.path+'.away')
  const missing = snapshot(dir)
  const wrong = {name:game.name,data:keypadRom()}
  const match = {...game,name:'moved.gba'}
  assert.deepEqual(await locate([wrong]),{status:'mismatch'})
  assert.deepEqual(snapshot(dir),missing)
  await assert.rejects(locate([game,match]),{code:'EAMBIGUOUS'})
  assert.deepEqual(snapshot(dir),missing)

  const saves = snapshot(session)
  const {target} = peekCatalogV2(dir)
  const repaired = await repairFromZip(dir,selected,zip([wrong,match]),key,rom)
  assert.deepEqual(repaired.target,target)
  assert.deepEqual(snapshot(session),saves)
  assert.deepEqual(fs.readFileSync(selected.path+'.away'),rom)
})

test('re-add reports restored progress only after reading the saved position and every payload', async t => {
  const {dir,path,add,key,row,session} = await savedImport(t)
  const [id] = fs.readdirSync(join(session,'generations'))
  const saves = snapshot(session)
  const remove = () => withCatalogWriter(dir,lease => removeGameV2(lease,row(),{confirmed:true}))
  for (const file of ['manifest.json',...Object.values(filenames)]) {
    assert.equal((await remove()).deletedCopy,true)
    const part = join(session,'generations',id,file)
    const bytes = fs.readFileSync(part)
    fs.writeFileSync(part,'damaged')
    const result = await add()
    assert.equal(result.status,'added',file)
    assert.ok(!result.restored,file)
    assert.equal(fs.readFileSync(part,'utf8'),'damaged')
    fs.writeFileSync(part,bytes)
  }
  const old = row()
  await remove()
  const result = await add()
  assert.equal(result.restored,true)
  assert.equal(result.selected,key)
  assert.equal(peekCatalogV2(dir).target,null)
  await assert.rejects(withCatalogWriter(dir,lease => removeGameV2(lease,old,{confirmed:true})),stale)
  assert.equal(row().hidden,false)
  assert.deepEqual(snapshot(session),saves)
  assert.deepEqual(fs.readFileSync(path),rom)
})

test('folder inspection closes each source before opening the next and stops at a choice', async t => {
  const {put, zip, snapshot} = fixture(t)
  const first = put('first.gba', rom)
  const choose = zip([game, {...game, name: 'another.gba'}])
  const later = put('later.gba', rom)
  const before = snapshot()
  const open = t.mock.method(fs, 'openSync')
  const {closeSync} = fs
  const closedAt = []
  t.mock.method(fs, 'closeSync', fd => {
    closedAt.push(open.mock.callCount())
    closeSync(fd)
  })
  const entries = [first, choose, later].map(path => ({name: basename(path)}))
  const page = await previewFiles({path: dirname(first), entries, folder: true, system: 'gba'})
  assert.deepEqual(open.mock.calls.map(call => call.arguments[0]), [first, choose])
  assert.deepEqual(closedAt, [1, 2])
  assert.equal(page.handle({type: 'cancel'}).kind, 'edit')
  assert.deepEqual(snapshot(), before)
})

test('preview explains every outcome, deduplicates extracted bytes and cancels without writes', async t => {
  const {dir, put, zip, snapshot} = fixture(t)
  const plain = put('Original.gba', rom)
  const packed = zip([game])
  const before = snapshot()
  const rows = [await candidate(plain), await candidate(packed),
    {label: 'multiple.zip', reason: 'Skipped by choice.'},
    {label: 'empty.zip', code: 'EUNSUPPORTED', reason: 'No supported game found. Choose a .gba file or a .zip containing one.'}]
  const preview = previewImports(dir, rows)
  assert.deepEqual(preview.counts, {new: 1, duplicate: 1, skipped: 1, unsupported: 1})
  assert.deepEqual(preview.items.map(item => item.status), ['new', 'duplicate', 'skipped', 'unsupported'])
  assert.deepEqual(preview.items.map(item => item.label), rows.map(row => row.label))
  assert.ok(preview.items.every(item => item.reason && !('rom' in item)))
  assert.deepEqual(preview.items.slice(2).map(item => item.reason), rows.slice(2).map(row => row.reason))
  assert.deepEqual(snapshot(), before)
  await preview.cancel()
  assert.equal((await preview.confirm()).status, 'cancelled')
  for (const {token} of rows.slice(0, 2)) await assert.rejects(confirmSelection(token), stale)
  const aborted = previewImports(dir, [await candidate(plain)])
  assert.equal((await aborted.confirm({signal: AbortSignal.abort()})).status, 'cancelled')
  assert.deepEqual(snapshot(), before)
})

test('partial confirmation skips a replaced source and selects the first successful game', async t => {
  const {dir, put, zip} = await prepared(t)
  const changed = testRom(), last = testRom()
  changed[changed.length - 1] = 1
  last[last.length - 1] = 2
  const path = put('Changed.gba', changed)
  const packed = zip([game])
  const archiveBytes = fs.readFileSync(packed)
  const plain = put('Last.gba', last)
  const duplicate = put('Copy.gba', rom)
  const rows = [await candidate(path), await candidate(packed), await candidate(duplicate), await candidate(plain)]
  const preview = previewImports(dir, rows)
  assert.equal(preview.counts.new, 3)
  assert.equal(preview.counts.duplicate, 1)
  assert.equal(preview.items[1].title, 'demo')
  fs.renameSync(put('replacement.gba', changed), path)
  const {status, count, selected, failures} = await preview.confirm()
  assert.equal(status, 'added')
  assert.equal(count, 2)
  assert.equal(selected, gameKey(gba.identify(rom)))
  assert.deepEqual(failures.map(failure => failure.label), ['Changed.gba'])
  assert.ok(failures[0].reason)
  const catalog = peekCatalogV2(dir)
  assert.equal(catalog.entries.length, 2)
  assert.equal(catalog.target, null)
  assert.equal(catalog.nextOrder, 1)
  assert.equal(fs.existsSync(managedRomPath(dir, gba.identify(changed))), false)
  for (const [bytes, title] of [[rom, 'demo'], [last, 'Last']]) {
    const identity = gba.identify(bytes)
    const row = catalog.entries.find(entry => gameKey(entry.game) === gameKey(identity))
    assert.equal(row.title, title)
    assert.equal(row.activity, null)
    assert.ok(row.addedAt && row.importId && verifyManagedOwnership(dir, row).verified)
    assert.deepEqual(fs.readFileSync(row.path), bytes)
  }
  for (const [file, bytes] of [[path, changed], [packed, archiveBytes], [duplicate, rom], [plain, last]])
    assert.deepEqual(fs.readFileSync(file), bytes)
})

test('busy game and catalog leave the link and save intact until explicit promotion', async t => {
  const {dir, put, lease, snapshot: all} = await prepared(t)
  const path = put('Linked.gba', rom)
  const identity = gba.identify(rom)
  const key = gameKey(identity)
  const activity = {order: 1, playedAt: 123}
  const target = {key, order: 1}
  await editCatalogV2(lease, data => {
    data.entries.push(libraryEntryV2(identity, path, data.revision + 1,
      {ordinal: 1, favorite: true, title: 'My game', addedAt: 42, activity}))
    data.target = target
    data.nextOrder = 2
  })
  const session = lockGame(identity, dir, lease)
  try {
    const base = initializeIndexV2(session)
    const stage = prepareGenerationV2(savedMoment(candidateBuild, 1), true, identity, positionReader(candidateBuild))
    const ref = stage(session)
    const slot = {name: 'Keep', locked: true, ref}
    publishIndexV2(session, base, {...base, revision: 1, slots: [null, null, null, slot]})
  } finally { session.close() }
  const before = all()
  for (const name of ['game', 'catalog']) {
    const preview = previewImports(dir, [await candidate(path)])
    assert.equal(preview.counts.new, 1)
    const busy = name === 'game' ? lockGame(identity, dir, lease) : lockGuard(lease, 'catalog')
    try {
      const result = await preview.confirm()
      assert.equal(result.status, 'failed', name)
      assert.equal(result.count, 0)
      assert.equal(result.selected, null)
      assert.deepEqual(result.failures.map(failure => failure.label), ['Linked.gba'])
      assert.ok(result.failures[0].reason)
    } finally { busy.close() }
    assert.deepEqual(all(), before)
  }
  const saves = snapshot(session.dir)
  const result = await previewImports(dir, [await candidate(path)]).confirm()
  assert.deepEqual(result, {status: 'added', count: 1, selected: key, failures: []})
  const catalog = peekCatalogV2(dir)
  assert.equal(catalog.entries.length, 1)
  const [row] = catalog.entries
  assert.ok(verifyManagedOwnership(dir, row).verified)
  assert.deepEqual([row.title, row.favorite, row.ordinal, row.addedAt], ['My game', true, 1, 42])
  assert.deepEqual(row.activity, activity)
  assert.deepEqual(catalog.target, target)
  assert.equal(catalog.nextOrder, 2)
  assert.deepEqual(fs.readFileSync(path), rom)
  assert.deepEqual(snapshot(session.dir), saves)
})

// Only the child intercepts native publication. Kill at the journal unlink
// or after its directory barrier so no JS cleanup can repair either image.
const interruptImport = String.raw`
  import assert from 'node:assert/strict'
  import fs from 'node:fs'
  import {dirname, join} from 'node:path'
  import {lockGame, lockGuard} from './src/data/lock.mjs'
  import {peekCatalogV2} from './src/data/library/catalog.mjs'
  import {previewImports} from './src/app/reconcile.mjs'
  import {inspectSelection} from './src/data/library/selection.mjs'
  import {openCurrentWriter} from './src/data/upgrade/replay.mjs'

  const [side, root, source, copy, journal] = process.argv.slice(1)
  const token = await inspectSelection(source)
  const lease = await openCurrentWriter(root)
  const get = process.getBuiltinModule
  let renamed = false, synced = false, committed, removed = false
  process.getBuiltinModule = name => {
    const mod = get(name)
    if (name !== 'node:ffi') return mod
    return {dlopen(...args) {
      const lib = mod.dlopen(...args)
      return {functions: {renamex_np(from, to, flags) {
        if (to.equals(Buffer.from(copy + '\0'))) {
          assert.equal(flags, 4)
          assert.throws(() => lockGame(token.game, root, lease), {code: 'EBUSY'})
          assert.throws(() => lockGuard(lease, 'catalog'), {code: 'EBUSY'})
          renamed = true
        }
        return lib.functions.renamex_np(from, to, flags)
      }}}
    }}
  }
  const kill = () => process.kill(process.pid, 'SIGKILL')
  const {fsyncSync, unlinkSync} = fs
  fs.fsyncSync = fd => {
    fsyncSync(fd)
    const stat = fs.fstatSync(fd, {bigint: true})
    if (!stat.isDirectory()) return
    const at = dir => fs.statSync(dir, {bigint: true}).ino === stat.ino
    if (removed && at(dirname(journal))) kill()
    if (renamed && at(dirname(copy)) && fs.existsSync(copy)) synced = true
    if (synced && at(root) && !fs.existsSync(join(root, 'catalog.pending.json')))
      committed = peekCatalogV2(root).entries[0]?.importId
  }
  fs.unlinkSync = path => {
    if (path !== journal) return unlinkSync(path)
    const {record} = JSON.parse(fs.readFileSync(path))
    fs.writeSync(1, JSON.stringify({record, committed}))
    if (side === 'before') kill()
    unlinkSync(path)
    removed = true
  }
  const result = await previewImports(root, [{label: token.name, token}]).confirm()
  throw Error('Missed retirement boundary for ' + JSON.stringify(result))
`

for (const side of ['before', 'after']) test('SIGKILL ' + side + ' retirement leaves one durable import', async t => {
  const {dir, env, put} = await prepared(t)
  const source = put('Original.gba', rom)
  const identity = gba.identify(rom)
  const copy = managedRomPath(dir, identity)
  const journal = join(dir, 'games', gameKey(identity), 'import.json')
  const args = ['--experimental-ffi', '--input-type=module', '-e', interruptImport, side, dir, source, copy, journal]
  const child = spawnSync(process.execPath, args, {
    cwd: join(import.meta.dirname, '../..'), env, encoding: 'utf8', timeout: 15000
  })
  assert.equal(child.signal, 'SIGKILL', child.stderr)
  const {record, committed} = JSON.parse(child.stdout)
  assert.equal(record.phase, 'ready')
  assert.equal(record.key, gameKey(identity))
  assert.equal(record.path, copy)
  assert.ok(record.operation)
  assert.equal(committed, record.operation)
  assert.equal(fs.existsSync(journal), side === 'before')
  if (side === 'before') assert.deepEqual(JSON.parse(fs.readFileSync(journal)).record, record)
  assert.equal(fs.existsSync(record.stage), false)
  assert.deepEqual(fs.readFileSync(copy), rom)
  assert.deepEqual(fs.readFileSync(source), rom)
  const catalog = peekCatalogV2(dir)
  assert.equal(catalog.revision, record.revision + 1)
  assert.equal(catalog.entries.length, 1)
  for (const name of ['library.json', 'library.backup.json']) {
    const {record: saved} = JSON.parse(fs.readFileSync(join(dir, name)))
    const [entry] = saved.entries
    assert.equal(entry.hidden, false)
    assert.equal(entry.importId, record.operation)
    assert.deepEqual(entry.managedCopy, {...record.identity, path: copy})
    assert.ok(verifyManagedOwnership(dir, entry).verified)
  }

  // A duplicate retry must leave an unresolved journal for recovery.
  const before = inventoryTree(dir)
  const writes = t.mock.method(fs, 'writeFileSync')
  const retry = previewImports(dir, [await candidate(source)],{inspect:() => ({status:'ready'})})
  assert.equal(retry.counts.duplicate, 1)
  assert.deepEqual(await retry.confirm(), {status: 'duplicate', count: 0, selected: null, failures: []})
  assert.equal(writes.mock.callCount(), 0)
  assert.deepEqual(inventoryTree(dir), before)
})

test('a source replaced after staging cannot be published even with identical bytes', async t => {
  const {dir,root} = storageFixture(t)
  fs.chmodSync(dir, 0o700)
  const path = join(root,'Late.gba')
  fs.writeFileSync(path,rom)
  const token = await inspectSelection(path)
  const preview = previewImports(dir,[{label:'Late.gba',token}])
  const write = fs.writeFileSync
  let replaced = false
  t.mock.method(fs,'writeFileSync',function (file,bytes,...rest) {
    const result = write(file,bytes,...rest)
    if (!replaced && typeof file === 'number' && Buffer.isBuffer(bytes) && bytes.equals(rom)) {
      replaced = true
      write(path + '.new',rom)
      fs.renameSync(path + '.new',path)
    }
    return result
  })
  const result = await preview.confirm()
  assert.equal(replaced,true)
  assert.equal(result.status,'failed')
  assert.equal(result.count,0)
  assert.deepEqual(fs.readFileSync(path),rom)
  assert.deepEqual(fs.readdirSync(join(dir,'roms','gba')),[])
  assert.deepEqual(peekCatalogV2(dir).entries,[])
})

test('cancelling a folder after its first commit skips the rest and keeps the actual selection', async t => {
  const {root,dir} = storageFixture(t)
  fs.chmodSync(dir, 0o700)
  const files = []
  for (const [label,bytes] of [['One.gba',rom],['Two.gba',keypadRom()]]) {
    fs.writeFileSync(join(root,label),bytes)
    files.push({label,token:await inspectSelection(join(root,label))})
  }
  const controller = new AbortController()
  const unlink = fs.unlinkSync
  t.mock.method(fs,'unlinkSync',file => {
    unlink(file)
    if (file.endsWith('/import.json')) controller.abort()
  })
  const preview = previewImports(dir,files)
  const result = await preview.confirm({signal:controller.signal})
  assert.equal(result.status,'added')
  assert.equal(result.count,1)
  assert.deepEqual(result.failures,[{label:'Two.gba',reason:'Cancelled.'}])
  assert.equal(peekCatalogV2(dir).views.gba.selectedKey,result.selected)
  assert.equal(peekCatalogV2(dir).entries.length,1)
  assert.equal(cancelSelection(files[1].token),false)
})

test('a newer hide wins over an earlier import preview without stranding a copy', async t => {
  const {dir,lease,put} = await prepared(t)
  const path = put('External.gba',rom)
  const game = gba.identify(rom)
  await editCatalogV2(lease,data => {
    data.entries.push(libraryEntryV2(game,path,data.revision + 1,{ordinal:1}))
  })
  const preview = previewImports(dir,[await candidate(path)])
  assert.equal(preview.counts.new,1)
  await editCatalogV2(lease,data => {
    Object.assign(data.entries[0],{hidden:true,visibility:data.revision + 1})
  })
  const before = peekCatalogV2(dir)
  const result = await preview.confirm()
  assert.equal(result.status,'failed')
  assert.equal(result.count,0)
  assert.deepEqual(peekCatalogV2(dir),before)
  assert.deepEqual(fs.readdirSync(join(dir,'roms','gba')),[])
  assert.deepEqual(fs.readFileSync(path),rom)
})

test('retired members are skipped, out-of-range neighbors do not hide one valid member, and shared suffixes narrow or prompt with systems', async t => {
  const {dir, put, zip, snapshot} = fixture(t)
  const simDesc = testRegistry.resolve(simulated.id)
  const altBoard = systemProfile({...simulated, id: 'alt-board', name: 'Alt Board',
    extensions: ['.gba', '.alt'], minBytes: 2, maxBytes: rom.length,
    validate(bytes) { if (bytes[0] !== 7) throw Error('Wrong board.') }})
  const dual = systemProfile({...simulated, id: 'dual', name: 'Dual Console',
    extensions: ['.gba', '.alt'], minBytes: gba.minBytes, maxBytes: gba.maxBytes, validate() {}})
  const boardRegistry = createRegistry([
    gbaDescriptor,
    {profile: altBoard, factory: 'alt-board', bridge: null, builds: simDesc.builds, order: 1},
    {status: 'retired', profile: gb, order: 2}
  ])
  const dualRegistry = createRegistry([
    gbaDescriptor,
    {profile: dual, factory: 'dual', bridge: null, builds: simDesc.builds, order: 1},
    {status: 'retired', profile: gb, order: 2}
  ])

  const rawGba = put('shared.gba', rom)
  const rawAlt = put('board.alt', Buffer.from([7, 8]))
  const rawRetired = put('retired.gb', rom)
  const besideRetired = put('beside.zip', archive([
    {name: 'old.gb', data: rom, crc: 0},
    {name: 'tiny.gba', data: Buffer.from([1])},
    game
  ]).bytes)
  const allTooSmall = put('small.zip', archive([
    {name: 'a.gba', data: Buffer.from([1, 2])},
    {name: 'b.gba', data: Buffer.from([3, 4])}
  ]).bytes)
  const dualZip = zip([
    {name: 'old.gb', data: rom, crc: 0},
    {name: 'shared.gba', data: rom}
  ])
  const before = snapshot()

  // Retired files and explicit retired system are refused; a valid member beside retired and tiny ones resolves cleanly.
  await assert.rejects(inspectSelection(rawRetired, {registry: boardRegistry}), {code: 'EUNSUPPORTED'})
  await assert.rejects(inspectSelection(besideRetired, {registry: boardRegistry, system: 'gb'}), {code: 'EUNSUPPORTED'})
  await assert.rejects(inspectSelection(allTooSmall, {registry: dualRegistry, interactive: true}), {code: 'EZIP'})
  const validOnly = await inspectSelection(besideRetired, {registry: boardRegistry})
  assert.deepEqual(validOnly.game, gba.identify(rom))
  assert.equal(validOnly.name, game.name)
  assert.deepEqual((await confirmSelection(validOnly)).rom, rom)

  // Board validation narrows shared suffixes for both raw files and single-member ZIPs.
  const narrowedRaw = await inspectSelection(rawGba, {registry: boardRegistry})
  assert.deepEqual(narrowedRaw.game, gba.identify(rom))
  assert.equal(cancelSelection(narrowedRaw), true)
  const altReady = await inspectSelection(rawAlt, {registry: boardRegistry})
  assert.deepEqual(altReady.game, altBoard.identify(Buffer.from([7, 8])))
  assert.equal(cancelSelection(altReady), true)

  // Two eligible systems for one member or raw file fail unattended and resolve by explicit system.
  await assert.rejects(inspectSelection(dualZip, {registry: dualRegistry}), {code: 'EAMBIGUOUS'})
  await assert.rejects(inspectSelection(rawGba, {registry: dualRegistry}), {code: 'EAMBIGUOUS'})
  for (const file of [dualZip, rawGba]) {
    const explicit = await inspectSelection(file, {registry: dualRegistry, system: 'dual'})
    assert.deepEqual(explicit.game, dual.identify(rom))
    assert.deepEqual((await confirmSelection(explicit)).rom, rom)
  }

  // Interactive ZIP ambiguity displays systems, refuses bare index, and carries index plus system.
  const zipChooser = await inspectSelection(dualZip, {registry: dualRegistry, interactive: true})
  assert.deepEqual(zipChooser, {kind: 'choose', path: dualZip, archive: true, choices: [
    {name: 'shared.gba', index: 1, system: 'gba', consoleName: gba.name},
    {name: 'shared.gba', index: 1, system: 'dual', consoleName: dual.name}
  ]})
  await assert.rejects(chooseSelection(zipChooser, 1), {code: 'EAMBIGUOUS'})
  await assert.rejects(chooseSelection(zipChooser, 1, {system: 'dual'}), stale)
  const zipChosen = await chooseSelection(
    await inspectSelection(dualZip, {registry: dualRegistry, interactive: true}), 1, {system: 'dual'})
  assert.deepEqual(zipChosen.game, dual.identify(rom))
  assert.deepEqual((await confirmSelection(zipChosen)).rom, rom)

  // Interactive raw ambiguity uses index null plus system, and rejects stale replacement or content tampering.
  const rawChooser = await inspectSelection(rawGba, {registry: dualRegistry, interactive: true})
  assert.deepEqual(rawChooser, {kind: 'choose', path: rawGba, archive: false, choices: [
    {name: 'shared.gba', index: null, system: 'gba', consoleName: gba.name},
    {name: 'shared.gba', index: null, system: 'dual', consoleName: dual.name}
  ]})
  await assert.rejects(chooseSelection(rawChooser, null), {code: 'EAMBIGUOUS'})
  const rawChosen = await chooseSelection(
    await inspectSelection(rawGba, {registry: dualRegistry, interactive: true}), null, {system: 'dual'})
  assert.deepEqual(rawChosen.game, dual.identify(rom))
  assert.deepEqual((await confirmSelection(rawChosen)).rom, rom)

  // Picker UI shows the console names, passes index and system, and cancels without writes.
  const page = await previewFiles({
    root: dir, path: dualZip, directory: dirname(dualZip), input: basename(dualZip),
    folder: false, registry: dualRegistry
  })
  assert.deepEqual(page.model.items.map(item => [item.label, item.action]), [
    ['shared.gba', gba.name], ['shared.gba', dual.name]
  ])
  assert.match(page.model.description, /File 2 · Game Boy Advance · shared\.gba$/)
  page.handle({type: 'ui', key: {name: 'down'}})
  assert.match(page.model.description, /File 2 · Dual Console · shared\.gba$/)
  const review = await page.handle({type: 'ui', key: {name: 'return'}})
  assert.match(review.model.subtitle, /^Dual Console/)
  assert.equal(review.handle({type: 'cancel'}).kind, 'edit')

  for (const file of [dualZip, rawGba]) {
    const options = {root:dir, registry:dualRegistry, interactive:true}
    const blocked = await directSelection(file,{...options,interactive:false})
    assert.equal(blocked.error,true)
    assert.match(blocked.message,/interactive.*choose/i)
    const cancelled = await directSelection(file,options)
    assert.equal(cancelled.handle({type:'cancel'}).kind,'quit')
    const prompt = await directSelection(file,options)
    prompt.handle({type:'ui',key:{name:'down'}})
    const choice = await prompt.handle({type:'ui',key:{name:'return'}})
    const opened = await directSelection(file,{...options,...choice})
    assert.deepEqual(opened.identity,dual.identify(rom))
    assert.deepEqual(opened.rom,rom)
    if (choice.selection) assert.equal((await directSelection(file,{...options,...choice})).error,true)
    assert.deepEqual(snapshot(),before)
  }
  const stamped = takeArchive(await inspectSelection(dualZip, {registry: dualRegistry, system: 'dual'}))
  const injected = await directSelection(dualZip, {root: dir, registry: dualRegistry,
    archive: {...stamped, system: 'gba'}})
  assert.equal(injected.screen, 'open')
  assert.equal(injected.error, true)
  assert.match(injected.message, /changed/i)
  assert.equal(injected.identity, undefined)

  // Tampered bytes under the same stamp reject with EIDENTITY; file replacement rejects with ESTALE.
  const tamperedZipChooser = await inspectSelection(dualZip, {registry: dualRegistry, interactive: true})
  const altered = Buffer.from(rom)
  altered[altered.length - 1] ^= 1
  const fakeZip = archive([{name: 'old.gb', data: rom, crc: 0}, {name: 'shared.gba', data: altered}]).bytes
  const mockZipRead = t.mock.method(fs, 'readSync',
    (_, buf, at, count, offset) => fakeZip.copy(buf, at, offset, offset + count))
  await assert.rejects(chooseSelection(tamperedZipChooser, 1, {system: 'dual'}), {code: 'EIDENTITY'})
  mockZipRead.mock.restore()

  const staleRawChooser = await inspectSelection(rawGba, {registry: dualRegistry, interactive: true})
  const staleZipChooser = await inspectSelection(dualZip, {registry: dualRegistry, interactive: true})
  fs.renameSync(put('replace.gba', rom), rawGba)
  fs.renameSync(put('replace.zip', fs.readFileSync(dualZip)), dualZip)
  const afterReplace = snapshot()
  await assert.rejects(chooseSelection(staleRawChooser, null, {system: 'dual'}), stale)
  await assert.rejects(chooseSelection(staleZipChooser, 1, {system: 'dual'}), stale)
  assert.deepEqual(snapshot(), afterReplace)
  assert.deepEqual(afterReplace, before)
})

if (process.platform === 'win32') test('Windows registered managed import and replay', async () => {
  const {execFileSync} = await import('node:child_process')
  const {stageWindows,bootstrapHeader,launcherFlags} = await import('../../scripts/inputs.mjs')
  const {Stage:stage,UcrtBin:bin,SystemRoot} = process.env
  const pin = stageWindows(stage,{...process.env,Core:'gba',Gba:'1'},process.execPath)
  const cwd = join(stage,'inputs'), exe = join(stage,'tames.exe')
  const env = {SystemRoot,PATH:join(SystemRoot,'System32')}
  const bridge = checksum(fs.readFileSync(join(stage,'images/bridge.dll')))
  assert.equal(bridge,'6a40a5f59e9ebc62613a1563ef3870c311966ed0bc22859321d307a9ffee1e5b')
  assert.equal(JSON.parse(fs.readFileSync(join(stage,'registration.json'))).cores.gba.images['bridge.dll'],bridge)
  const other = Buffer.from(rom)
  other[other.length-1] ^= 1
  const zip = archive([{name:'one.gba',data:other},{name:'two/game.gba',data:rom,method:8}]).bytes
  fs.writeFileSync(join(cwd,'選択 game.gba'),rom)
  fs.writeFileSync(join(cwd,'games.zip'),zip)
  fs.writeFileSync(join(cwd,'large.zip'),archive([{name:'large.gba',data:rom,method:8,size:gba.maxBytes+1}]).bytes)

  // Stop inside the disposable controller at real NTFS publication boundaries.
  const service = join(stage,'src/data/files.mjs')
  const publish = 'stage.publish(destination)'
  fs.writeFileSync(service,fs.readFileSync(service,'utf8').replace(publish,
    'globalThis.beforeMove?.(target)\n    '+publish+'\n    globalThis.afterMove?.(target)'))
  fs.writeFileSync(join(stage,'terminal.mjs'),`
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    import {dirname,join} from 'node:path'
    import {crc32} from 'node:zlib'
    import {checksum} from './src/contracts/records.mjs'
    import {v2Registry} from './src/systems/registry.mjs'
    import {probeImport} from './src/systems/adapter.mjs'
    import {previewImports,withCatalogWriter} from './src/app/reconcile.mjs'
    import {locateGameV2} from './src/data/library/activity.mjs'
    import {readWindowsRecord,writeNew} from './src/data/files.mjs'
    import {openCurrentWriter} from './src/data/upgrade/replay.mjs'
    import {chooseSelection,inspectSelection} from './src/data/library/selection.mjs'
    import {peekCatalogV2} from './src/data/library/catalog.mjs'
    import {isManagedProofShape} from './src/data/library/catalog-records.mjs'
    import {verifyManagedOwnership} from './src/data/library/managed.mjs'
    import {recordOpenV2} from './src/data/storage/activity.mjs'
    import {positionReader} from './src/data/storage/read.mjs'
    import {verifiedProgress} from './src/data/preview.mjs'
    await import('./src/systems/windows.mjs')
    ${capture}
    ${savedMoment}
    ${repairFromZip}
    const [mode,cut] = process.argv.slice(2)
    const base = join(import.meta.dirname,'inputs'), root = join(base,cut)
    const raw = join(base,'選択 game.gba'), zip = join(base,'games.zip')
    const rom = fs.readFileSync(raw)
    const {profile,defaultBuild,defaultBuildId} = v2Registry.resolve('gba')
    const build = defaultBuild // capture uses the fixture module's build binding.
    const game = profile.identify(rom)
    assert.equal(game.digest,'${checksum(rom)}')
    const key = 'gba/'+game.digest, dir = join(root,'games','gba',game.digest)
    const journal = join(dir,'import.json'), pending = join(root,'catalog.pending.json')
    const record = path => readWindowsRecord(path,262144)
    const peek = () => peekCatalogV2(root)
    async function preview(path) {
      let token = await inspectSelection(path,{system:'gba',interactive:true})
      if (path === zip) {
        assert.deepEqual(token.choices.map(item => item.name),['one.gba','two/game.gba'])
        token = await chooseSelection(token,1,{system:'gba'})
      }
      assert.deepEqual(token.game,game)
      return previewImports(root,[{token,label:token.name}])
    }
    if (mode === 'confirm') {
      assert.equal((await (await preview(zip)).cancel()).status,'cancelled')
      await assert.rejects(inspectSelection(join(base,'large.zip'),{system:'gba'}),{code:'EZIP'})
      for (const path of [zip,raw]) {
        const review = await preview(path)
        fs.renameSync(path,path+'.original')
        fs.copyFileSync(path+'.original',path)
        assert.equal((await review.confirm()).status,'failed')
        fs.unlinkSync(path)
        fs.renameSync(path+'.original',path)
      }
      assert.equal(fs.existsSync(root),false)
      const lease = await openCurrentWriter(root)
      const lock = lease.claim({games:[game]}).sessions.get(key)
      const initial = {...savedMoment(defaultBuild,7),game}
      initial.payloads.state.writeUInt32LE(crc32(rom),8)
      initial.payloads.frame.fill(255)
      recordOpenV2(lock,{key,order:1,visibility:0},{path:raw,playedAt:10,initial},positionReader(defaultBuild))
      lease.close()
      const save = join(dir,'game.json'), before = record(save)
      const added = await (await preview(zip)).confirm()
      assert.equal(added.status,'added',JSON.stringify(added))
      assert.equal(added.selected,key)
      const catalog = peek()
      assert.equal(catalog.entries.length,1)
      const [row] = catalog.entries
      const {info,bytes} = record(row.path)
      assert.deepEqual(bytes,rom)
      assert.deepEqual(row.managedCopy,{platform:'win32',path:info.path,owner:info.owner,
        volume:String(info.dev),fileId:info.ino,digest:game.digest})
      for (const invalid of [{owner:0},{fileId:info.ino.slice(0,16)},{volume:'01'},
        {platform:'posix'},{path:info.path+':stream'},{inode:'1'}])
        assert.equal(isManagedProofShape({...row.managedCopy,...invalid}),false)
      assert.equal(verifyManagedOwnership(root,row).verified,true)
      assert.equal((await (await preview(raw)).confirm()).status,'duplicate')
      assert.deepEqual(peek(),catalog)
      assert.deepEqual(record(save),before)
      assert.equal(verifiedProgress(root,row),true)
      fs.renameSync(row.path,row.path+'.away')
      const repaired = await repairFromZip(root,row,zip,key,rom)
      assert.deepEqual(record(save),before)
      fs.renameSync(row.path,row.path+'.original')
      writeNew(row.path,rom)
      assert.equal(verifyManagedOwnership(root,repaired.entries[0]).verified,false)
      assert.equal((await (await preview(raw)).confirm()).status,'failed')
      assert.deepEqual(peek(),repaired)
      assert.deepEqual(record(row.path).bytes,rom)
    } else if (mode === 'cut') {
      const stop = code => { fs.writeSync(1,'cut '+cut); process.exit(code) }
      globalThis.afterMove = target => {
        if (target === journal && JSON.parse(record(target).bytes).record.phase === cut) stop(71)
      }
      globalThis.beforeMove = target => {
        if (cut === 'staged' && target === pending) stop(72)
        if (cut === 'decided' && target === join(root,'library.json') && fs.existsSync(pending)) stop(73)
      }
      const result = await (await preview(raw)).confirm()
      assert.fail(JSON.stringify(result))
    } else {
      const {record:intent} = JSON.parse(record(journal).bytes)
      const {stage,path,identity,operation} = intent
      const early = cut === 'writing' || cut === 'ready'
      assert.equal(intent.phase,early ? cut : 'ready')
      const copy = early ? stage : path
      const original = record(copy)
      assert.equal(original.info.ino,identity.fileId)
      assert.deepEqual(original.bytes,cut === 'writing' ? Buffer.alloc(0) : rom)
      const unrelated = join(dirname(stage),'.import-unrelated.gba')
      writeNew(unrelated,rom)
      let probes = 0
      async function reopen(swap = false) {
        const lease = await openCurrentWriter(root,{inspectImport(system) {
          const report = probeImport(system)
          assert.deepEqual(report,{status:'ready',system:'gba',buildId:defaultBuildId})
          probes++
          if (swap) {
            fs.renameSync(pending,pending+'.original')
            writeNew(pending,record(pending+'.original').bytes)
          }
          return report
        }})
        try {
          if (cut === 'decided') lease.recoverPendingImport()
          else lease.claim({games:[game]})
        } finally { lease.close() }
      }
      if (cut === 'writing' || cut === 'decided') {
        const target = early ? journal : pending
        const originalRecord = record(target)
        fs.renameSync(target,target+'.original')
        fs.mkdirSync(target)
        await assert.rejects(reopen(),{code:early ? 'ERECOVERY' : 'ECATALOG'})
        fs.rmdirSync(target)
        fs.renameSync(target+'.original',target)
        assert.deepEqual(record(target).bytes,originalRecord.bytes)
        probes = 0
      }
      const saved = record(journal)
      if (early) {
        fs.renameSync(stage,stage+'.original')
        writeNew(stage,original.bytes)
        await assert.rejects(reopen(),{code:'ERECOVERY'})
        assert.deepEqual(record(journal),saved)
        assert.deepEqual(record(stage).bytes,original.bytes)
        fs.unlinkSync(stage)
        fs.renameSync(stage+'.original',stage)
      } else if (cut === 'decided') {
        const decision = record(pending)
        await assert.rejects(reopen(true),{code:'ECATALOG'})
        assert.deepEqual(record(journal),saved)
        assert.notEqual(record(pending).info.ino,decision.info.ino)
        assert.deepEqual(record(pending).bytes,decision.bytes)
        fs.unlinkSync(pending)
        fs.renameSync(pending+'.original',pending)
      }
      await reopen()
      assert.equal(probes,cut === 'staged' ? 1 : 2)
      assert.equal(fs.existsSync(journal) || fs.existsSync(stage) || fs.existsSync(pending),false)
      assert.equal(fs.existsSync(join(root,'.catalog-'+operation)),false)
      assert.deepEqual(record(unrelated).bytes,rom)
      const committed = cut === 'decided'
      assert.equal(fs.existsSync(path),committed)
      assert.equal(peek().entries.length,Number(committed))
      if (committed) {
        const [entry] = peek().entries
        assert.equal(entry.importId,operation)
        assert.equal(verifyManagedOwnership(root,entry).verified,true)
      }
    }
    assert.equal(checksum(fs.readFileSync(zip)),'${checksum(zip)}')
    assert.deepEqual(fs.readFileSync(raw),rom)
    console.log('passed '+cut)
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
  function run(mode,cut,code = 0) {
    const result = spawnSync(exe,[mode,cut],{cwd,env,encoding:'utf8',timeout:35000,stdio:'pipe'})
    assert.ifError(result.error)
    assert.equal(result.status,code,result.stderr)
    assert.ok(result.stdout.includes((code ? 'cut ' : 'passed ')+cut),result.stdout)
  }
  run('confirm','store')
  for (const [cut,code] of Object.entries({writing:71,ready:71,staged:72,decided:73})) {
    run('cut',cut,code)
    run('reopen',cut)
  }
})
