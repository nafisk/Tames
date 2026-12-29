import assert from 'node:assert/strict'
import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {crc32} from 'node:zlib'
import {previewImports, withCatalogWriter} from '../../src/app/reconcile.mjs'
import {locateGameV2, removeGameV2} from '../../src/data/library/activity.mjs'
import {inspectSelection} from '../../src/data/library/selection.mjs'
import {previewServiceV2} from '../../src/data/preview.mjs'
import {gba, systemProfile} from '../../src/systems/profile.mjs'
import {createRegistry} from '../../src/systems/registry.mjs'
import {archive} from '../fixtures/archive.mjs'
import {simulated, testRegistry} from '../fixtures/console.mjs'
import {checksum} from '../../src/contracts/records.mjs'
import {lockGame, lockGuard} from '../../src/data/lock.mjs'
import {openWriter} from '../../src/data/upgrade/replay.mjs'
import {gameKey, libraryEntryV2, nextOrdinal} from '../../src/data/library/catalog-records.mjs'
import {editCatalogV2, guardedCatalogV2, peekCatalogV2, repairGuardedCatalogV2,
  updateCatalog} from '../../src/data/library/catalog.mjs'
import {managedRomPath, stageManagedImport, verifyManagedOwnership} from '../../src/data/library/managed.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {snapshot, storageFixture} from '../fixtures/storage.mjs'
import {readImportIntent} from '../../src/data/library/import-intent.mjs'
import {savedMoment} from '../fixtures/records.mjs'
import {candidateBuild, expectedBuild} from '../../src/systems/mgba/compat.mjs'
import {recordOpenV2} from '../../src/data/storage/activity.mjs'
import {ownedIndexesV2} from '../../src/data/storage/index.mjs'
import {positionReader} from '../../src/data/storage/read.mjs'

const rom = testRom()
const game = {system:'gba', digest:checksum(rom)}
const key = gameKey(game)
const info = path => fs.lstatSync(path, {bigint:true, throwIfNoEntry:false})
const bytes = path => fs.readFileSync(path)
const read = path => JSON.parse(bytes(path))
const fail = () => { throw Object.assign(Error('Injected sync failure'), {code:'EIO'}) }

async function fixture(t) {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir)
  fs.chmodSync(root, 0o700)
  const lease = await openWriter(root)
  t.after(() => lease.close())
  const lock = lease.claim({games:[game]}).sessions.get(key)
  const path = managedRomPath(root, game)
  const journal = join(lock.dir, 'import.json')
  const stage = options => stageManagedImport(lease, lock, {game, rom}, options)
  return {...f, root, lease, lock, path, journal, stage, pending:join(root, 'catalog.pending.json'),
    primary:join(root, 'library.json'), mirror:join(root, 'library.backup.json')}
}

// Exercise only the storage contract. The application supplies its own
// title, duplicate, view and visibility policy at confirmation time.
function add(catalog, fields) {
  let row = catalog.entries.find(entry => gameKey(entry.game) === key)
  if (!row) {
    row = libraryEntryV2(game, fields.path, catalog.revision + 1, {ordinal:nextOrdinal(catalog)})
    catalog.entries.push(row)
  }
  Object.assign(row, fields)
}

function replace(path, contents = rom) {
  fs.writeFileSync(path + '.other', contents, {mode:0o600})
  fs.renameSync(path + '.other', path)
}

// All instrumented operations are synchronous. Restore before yielding.
function during(name, wrap, action) {
  const original = fs[name]
  try {
    fs[name] = wrap(original)
    return action()
  } finally { fs[name] = original }
}

function refers(fd, path) {
  const file = info(path)
  const stat = fs.fstatSync(fd, {bigint:true})
  return file?.dev === stat.dev && file.ino === stat.ino
}

test('journal precedes creation, writes and exclusive publication under both locks', async t => {
  const f = await fixture(t)
  const source = join(f.root, 'external.gba')
  fs.writeFileSync(source, rom)
  await editCatalogV2(f.lease, data => {
    data.entries.push(libraryEntryV2(game, source, data.revision + 1, {ordinal:1}))
  })
  const before = peekCatalogV2(f.root)
  const events = []
  const staged = during('openSync', open => (path, flags, ...rest) => {
    if (dirname(path) === dirname(f.path) && (flags & fs.constants.O_CREAT)) {
      const {record} = read(f.journal)
      assert.equal(record.stage, path)
      events.push(record.phase)
    }
    return open(path, flags, ...rest)
  }, () => during('writeFileSync', write => (fd, data, ...rest) => {
    if (data === rom) {
      const {record} = read(f.journal)
      assert.equal(record.identity.inode, String(fs.fstatSync(fd, {bigint:true}).ino))
      events.push(record.phase)
    }
    return write(fd, data, ...rest)
  }, f.stage))
  assert.deepEqual(events, ['preparing', 'writing'])
  const {record, checksum:seal} = read(f.journal)
  assert.equal(seal, checksum(JSON.stringify(record)))
  assert.equal(record.phase, 'ready')
  assert.equal(record.key, key)
  assert.equal(record.operation, staged.operation)
  assert.equal(record.revision, before.revision)
  assert.deepEqual(record.prior, before.entries[0])
  assert.equal(record.existed, false)
  assert.equal(record.path, f.path)
  assert.equal(dirname(record.stage), dirname(f.path))
  assert.equal(info(f.journal).mode & 0o777n, 0o600n)
  assert.equal(info(record.stage).mode & 0o777n, 0o600n)
  assert.deepEqual(record.identity, {path:record.stage, owner:process.getuid(),
    device:String(info(record.stage).dev), inode:String(info(record.stage).ino), digest:game.digest})
  assert.equal(info(f.path), undefined)
  lockGuard(f.lease, 'catalog').close()
  const result = staged.publish((data, fields) => {
    assert.throws(() => lockGame(game, f.root, f.lease), {code:'EBUSY'})
    assert.throws(() => lockGuard(f.lease, 'catalog'), {code:'EBUSY'})
    assert.equal(info(f.path), undefined)
    add(data, fields)
  })
  const [row] = result.entries
  assert.equal(row.importId, staged.operation)
  assert.deepEqual(row.managedCopy, {...record.identity, path:f.path})
  assert.ok(verifyManagedOwnership(f.root, row).verified)
  assert.deepEqual(bytes(f.primary), bytes(f.mirror))
  assert.deepEqual(peekCatalogV2(f.root), result)
  assert.deepEqual(bytes(source), rom)
  assert.deepEqual(bytes(f.path), rom)
  for (const file of [f.journal, f.pending, record.stage]) assert.equal(info(file), undefined)
  assert.throws(staged.cancel, {code:'ESTALE'})
})

test('cancel, busy catalog, stale revision and invalid decisions leave no stage or new entry', async t => {
  const f = await fixture(t)
  const before = f.snapshot()
  const cancel = f.stage()
  assert.throws(() => f.stage(), {code:'ERECOVERY'})
  cancel.cancel()
  assert.throws(() => cancel.publish(add), {code:'ESTALE'})
  const abort = new AbortController()
  const aborted = f.stage({signal:abort.signal})
  abort.abort()
  assert.throws(() => aborted.publish(add), {name:'AbortError'})
  const busy = f.stage()
  const guard = lockGuard(f.lease, 'catalog')
  try { assert.throws(() => busy.publish(add), {code:'EBUSY'}) }
  finally { guard.close() }
  for (const field of ['path', 'importId', 'managedCopy']) {
    const staged = f.stage()
    assert.throws(() => staged.publish((data, fields) => {
      add(data, fields)
      data.entries[0][field] = field === 'path' ? '/other.gba' : null
    }))
  }
  assert.deepEqual(f.snapshot(), before)
  const stale = f.stage()
  await editCatalogV2(f.lease, data => { data.nextOrder++ })
  assert.throws(() => stale.publish(add), {code:'ESTALE'})
  assert.equal(peekCatalogV2(f.root).nextOrder, 2)
  assert.equal(info(f.journal), undefined)
  assert.deepEqual(fs.readdirSync(dirname(f.path)), [])
})

test('unowned sessions, a v1 home, wrong games and stale journal images cannot publish', async t => {
  const f = await fixture(t)
  const old = storageFixture(t)
  await updateCatalog(old.dir, () => {})
  const legacy = lockGame(game, old.dir)
  t.after(() => legacy.close())
  const before = old.snapshot()
  for (const lease of [f.lease, {dir:legacy.dir, assertHeld() {}}, {dir:legacy.dir, exclusive:false, assertHeld() {}}]) {
    assert.throws(() => stageManagedImport(lease, legacy, {game, rom}), {code:'ERECOVERY'})
    assert.deepEqual(old.snapshot(), before)
  }
  assert.throws(() => stageManagedImport(f.lease, {...f.lock}, {game, rom}))
  assert.throws(() => stageManagedImport(f.lease, f.lock, {game:{...game, digest:'b'.repeat(64)}, rom}))
  assert.throws(() => stageManagedImport(f.lease, f.lock, {game, rom:Buffer.alloc(0)}))
  const staged = f.stage()
  fs.writeFileSync(f.journal, '{}')
  const changed = f.snapshot()
  assert.throws(() => staged.publish(add), {code:'ERECOVERY'})
  assert.throws(() => f.stage(), {code:'ERECOVERY'})
  assert.deepEqual(f.snapshot(), changed)
})

test('reuse preserves prior ownership only for the exact verified file', async t => {
  for (const owned of [false, true]) {
    const f = await fixture(t)
    let proof = null
    if (owned) proof = f.stage().publish(add).entries[0].managedCopy
    else fs.writeFileSync(f.path, rom, {mode:0o600})
    const inode = info(f.path).ino
    const cancelled = f.stage()
    assert.equal(cancelled.reused, true)
    cancelled.cancel()
    const reuse = f.stage()
    const intent = read(f.journal).record
    assert.equal(intent.existed, true)
    assert.equal(intent.identity.inode, String(inode))
    assert.equal(info(intent.stage), undefined)
    const row = reuse.publish(add).entries[0]
    assert.deepEqual(row.managedCopy, proof)
    assert.equal(verifyManagedOwnership(f.root, row).verified, owned)
    assert.equal(info(f.path).ino, inode)
    if (owned) {
      replace(f.path)
      assert.throws(f.stage)
      assert.notEqual(info(f.path).ino, inode)
    }
  }
})

test('raw and ZIP imports reconnect one save per system and recheck linked and managed files', async t => {
  const f = await fixture(t)
  const {root, path, lock} = f
  const initial = {...savedMoment(candidateBuild,7),game}
  initial.payloads.state.writeUInt32LE(crc32(rom),8)
  initial.payloads.frame.fill(255)
  recordOpenV2(lock,{key,order:1,visibility:0},{path,playedAt:10,initial},positionReader(candidateBuild))
  const saved = snapshot(lock.dir)
  f.lease.close()

  const registry = createRegistry([
    {profile:systemProfile({...gba,save:gba.save,extensions:['.gba','.alt']}),factory:'gba',bridge:null,builds:[candidateBuild]},
    {profile:systemProfile({...simulated,extensions:['.sim','.alt']}),factory:simulated.id,bridge:null,
      builds:testRegistry.resolve(simulated.id).builds}
  ])
  const raw = join(dirname(root),'Source.AlT'), zip = join(dirname(root),'Source.zip')
  const packed = archive([{name:'Game.ALT',data:rom,method:8}]).bytes
  fs.writeFileSync(raw,rom)
  fs.writeFileSync(zip,packed)
  const preview = async (source,system = game.system) => {
    const token = await inspectSelection(source,{registry,system})
    const inspect = ({system}) => ({system,status:'ready',buildId:registry.resolve(system).defaultBuildId})
    return previewImports(root,[{token,label:token.name}],{registry,inspect})
  }
  const edit = action => withCatalogWriter(root,action,{registry})
  const catalog = () => peekCatalogV2(root,{registry})
  const row = () => catalog().entries[0]
  const restart = async () => {
    const service = previewServiceV2(root,{registry})
    return (await service.read(row(),undefined,AbortSignal.timeout(5000))).action
  }
  const concurrent = await preview(zip)
  assert.equal((await (await preview(raw)).confirm()).selected,key)
  assert.equal(row().path,path)
  const before = f.snapshot()
  assert.equal((await concurrent.confirm()).status,'duplicate')
  assert.deepEqual(await edit(lease => removeGameV2(lease,row())),{removed:false,deletedCopy:false})
  assert.deepEqual(f.snapshot(),before)
  assert.equal(await restart(),'Resume')
  const remove = () => edit(lease => removeGameV2(lease,row(),{confirmed:true}))
  for (const source of [zip,raw]) {
    assert.equal((await remove()).deletedCopy,true)
    const result = await (await preview(source)).confirm()
    assert.equal(result.selected,key)
    assert.equal(result.restored,true)
    assert.equal(catalog().entries.length,1)
    assert.deepEqual(bytes(path),rom)
  }
  const second = await (await preview(raw,simulated.id)).confirm()
  assert.equal(second.selected,simulated.id + '/' + game.digest)
  assert.equal(catalog().entries[1].path,join(root,'roms',simulated.id,game.digest + '.sim'))

  replace(path)
  const swapped = info(path).ino
  assert.equal(await restart(),'Locate')
  assert.equal((await (await preview(zip)).confirm()).status,'failed')
  assert.equal((await remove()).retainedCopy,true)
  assert.equal(info(path).ino,swapped)
  assert.deepEqual(bytes(path),rom)
  assert.equal((await (await preview(zip)).confirm()).restored,true)
  fs.renameSync(path,path + '.moved')
  assert.equal((await edit(lease => locateGameV2(lease,row(),raw))).status,'located')
  assert.equal(row().path,raw)
  assert.equal(await restart(),'Resume')
  const other = Buffer.from(rom)
  other[other.length - 1] ^= 1
  const alternate = join(dirname(root),'Other.alt')
  fs.writeFileSync(alternate,other)
  assert.equal((await edit(lease => locateGameV2(lease,row(),alternate))).status,'mismatch')
  fs.renameSync(raw,raw + '.original')
  fs.renameSync(alternate,raw)
  assert.equal(await restart(),'Locate')
  assert.equal((await remove()).deletedCopy,false)
  assert.deepEqual(bytes(raw),other)
  assert.deepEqual(bytes(raw + '.original'),rom)
  assert.deepEqual(bytes(zip),packed)
  assert.deepEqual(snapshot(lock.dir),saved)
})

test('a changed destination is neither overwritten nor adopted, even with identical bytes', async t => {
  const f = await fixture(t)
  const staged = f.stage()
  fs.writeFileSync(f.path, rom, {mode:0o600})
  const inode = info(f.path).ino
  assert.throws(() => staged.publish(add))
  assert.equal(info(f.path).ino, inode)
  const reuse = f.stage()
  replace(f.path)
  assert.throws(() => reuse.publish(add))
  assert.deepEqual(bytes(f.path), rom)
  fs.writeFileSync(f.path, 'wrong')
  assert.throws(f.stage)
  assert.equal(bytes(f.path).toString(), 'wrong')
  fs.renameSync(f.path, f.path + '.saved')
  fs.symlinkSync(f.path + '.saved', f.path)
  assert.throws(f.stage)
  assert.ok(info(f.path).isSymbolicLink())
  assert.equal(info(f.journal), undefined)
  assert.equal(peekCatalogV2(f.root).entries.length, 0)
})

test('substituting a byte-identical file during descriptor read cannot create ownership', async t => {
  for (const reuse of [false, true]) {
    const f = await fixture(t)
    if (reuse) fs.writeFileSync(f.path, rom, {mode:0o600})
    let replacement
    during('readSync', readFile => (fd, ...args) => {
      const count = readFile(fd, ...args)
      if (replacement || !info(f.journal) || args[0].length !== rom.length) return count
      const file = reuse ? f.path : read(f.journal).record.stage
      if (refers(fd, file)) {
        replace(file)
        replacement = file
      }
      return count
    }, () => assert.throws(f.stage))
    assert.ok(replacement)
    assert.deepEqual(bytes(replacement), rom)
    assert.equal(peekCatalogV2(f.root).entries.length, 0)
    if (!reuse) assert.ok(info(f.journal))
  }
})

test('cancel refuses a substituted stage and a closed game owner', async t => {
  for (const fault of ['stage', 'closed']) {
    const f = await fixture(t)
    const staged = f.stage()
    const {stage} = read(f.journal).record
    if (fault === 'stage') replace(stage)
    else f.lock.close()
    const before = f.snapshot()
    assert.throws(staged.cancel)
    assert.deepEqual(f.snapshot(), before)
  }
})

test('publication rechecks identity after directory sync for fresh and reused files', async t => {
  for (const reuse of [false, true]) {
    const f = await fixture(t)
    if (reuse) fs.writeFileSync(f.path, rom, {mode:0o600})
    const staged = f.stage()
    const original = read(f.journal).record.identity
    during('fsyncSync', sync => fd => {
      sync(fd)
      if (refers(fd, dirname(f.path))) replace(f.path)
    }, () => assert.throws(() => staged.publish(add)))
    assert.notEqual(String(info(f.path).ino), original.inode)
    assert.deepEqual(bytes(f.path), rom)
    assert.ok(info(f.journal))
    assert.equal(peekCatalogV2(f.root).entries.length, 0)
    assert.throws(() => f.stage(), {code:'ERECOVERY'})
  }
})

test('definite short write is cleaned, uncertain sync leaves a blocker and never reports success', async t => {
  const f = await fixture(t)
  const before = f.snapshot()
  during('writeFileSync', write => (fd, data, ...rest) => {
    if (data !== rom) return write(fd, data, ...rest)
    write(fd, data.subarray(0, 20))
    throw Object.assign(Error('Full disk'), {code:'ENOSPC'})
  }, () => assert.throws(f.stage, {code:'ENOSPC'}))
  assert.deepEqual(f.snapshot(), before)

  for (const point of ['intent', 'game', 'stage', 'ready', 'rename', 'cancel']) {
    const f = await fixture(t)
    const staged = ['rename','cancel'].includes(point) ? f.stage() : null
    during('fsyncSync', sync => fd => {
      const next = join(f.lock.dir, '.import-next')
      if (point === 'intent' && refers(fd, next) ||
          point === 'game' && refers(fd, f.lock.dir) ||
          point === 'stage' && info(f.journal) && refers(fd, read(f.journal).record.stage) ||
          point === 'ready' && refers(fd, next) && read(next).record.phase === 'ready' ||
          point === 'rename' && refers(fd, dirname(f.path)) ||
          point === 'cancel' && refers(fd, f.lock.dir) && !info(f.journal)) fail()
      sync(fd)
    }, () => assert.throws(() => {
      if (point === 'cancel') staged.cancel()
      else if (staged) staged.publish(add)
      else f.stage()
    }, {code:'EIO'}, point))
    assert.equal(!!info(f.path), point === 'rename')
    assert.equal(peekCatalogV2(f.root).entries.length, 0)
    assert.throws(() => f.stage(), {code:'ERECOVERY'})
  }
})

test('an unidentified new file keeps its intent until recovery can inspect it', async t => {
  const f = await fixture(t)
  let stage
  during('openSync', open => (path, flags, ...rest) => {
    const fd = open(path, flags, ...rest)
    if ((flags & fs.constants.O_CREAT) && dirname(path) === dirname(f.path)) stage = fd
    return fd
  }, () => during('fstatSync', stat => (fd, ...rest) => {
    if (fd === stage) { stage = undefined; fail() }
    return stat(fd, ...rest)
  }, () => assert.throws(f.stage, {code:'EIO'})))
  const {record} = read(f.journal)
  assert.equal(record.phase,'preparing')
  assert.equal(record.identity,null)
  assert.equal(info(record.stage).size,0n)
  assert.equal(info(f.path),undefined)
  assert.throws(f.stage,{code:'ERECOVERY'})
})

test('a preexisting game must sync through its verified descriptor before catalog publication', async t => {
  const f = await fixture(t)
  fs.writeFileSync(f.path, rom, {mode:0o600})
  const inode = info(f.path).ino
  const staged = f.stage()
  during('fsyncSync', sync => fd => {
    if (refers(fd, f.path)) fail()
    return sync(fd)
  }, () => assert.throws(() => staged.publish(add), {code:'EIO'}))
  assert.equal(info(f.path).ino,inode)
  assert.deepEqual(bytes(f.path),rom)
  assert.equal(info(f.pending),undefined)
  assert.equal(peekCatalogV2(f.root).entries.length,0)
  assert.throws(f.stage,{code:'ERECOVERY'})
})

test('retiring or cleaning a decision holds the game but frees the catalog', async t => {
  const f = await fixture(t)
  for (const publish of [false,true]) {
    const staged = f.stage()
    let retired = false
    during('unlinkSync', unlink => path => {
      if (path === f.journal) {
        lockGuard(f.lease,'catalog').close()
        assert.throws(() => lockGame(game, f.root, f.lease), {code:'EBUSY'})
        retired = true
      }
      unlink(path)
    }, () => {
      if (publish) staged.publish(add)
      else assert.throws(() => staged.publish(() => {}))
    })
    assert.ok(retired)
  }
})

test('a vanished journal prevents installation even if the stage still matches', async t => {
  const f = await fixture(t)
  const staged = f.stage()
  const {stage} = read(f.journal).record
  fs.unlinkSync(f.journal)
  assert.throws(() => staged.publish(add), {code:'ERECOVERY'})
  assert.deepEqual(bytes(stage),rom)
  assert.equal(info(f.path),undefined)
  assert.equal(peekCatalogV2(f.root).entries.length,0)
})

test('pending import binds the game and operation and blocks generic completion and repair', async t => {
  for (const target of ['primary', 'mirror', 'pending']) {
    const f = await fixture(t)
    const staged = f.stage()
    const method = target === 'pending' ? 'unlinkSync' : 'renameSync'
    during(method, call => (...args) => {
      if (args.at(-1) === f[target]) fail()
      return call(...args)
    }, () => assert.throws(() => staged.publish(add), {code:'EIO'}))
    const {checksum:seal, ...body} = read(f.pending)
    assert.equal(seal, checksum(JSON.stringify(body)))
    assert.equal(body.kind, 'managed-import')
    assert.equal(body.key, key)
    assert.equal(body.operation, read(f.journal).record.operation)
    assert.equal(body.record.entries[0].importId, staged.operation)
    replace(f.path)
    const before = f.snapshot()
    assert.throws(() => peekCatalogV2(f.root), {code:'ECATALOG'})
    await assert.rejects(editCatalogV2(f.lease, assert.fail), {code:'EBUSY'})
    await assert.rejects(repairGuardedCatalogV2(f.lease), {code:'EBUSY'})
    assert.deepEqual(f.snapshot(), before)
  }
})

test('a later ordinary pending edit can replay with an older import ID', async t => {
  const f = await fixture(t)
  const staged = f.stage()
  staged.publish(add)
  const guard = lockGuard(f.lease, 'catalog')
  try {
    during('renameSync', rename => (from, to) => {
      if (to === f.primary) fail()
      rename(from, to)
    }, () => assert.throws(() => guardedCatalogV2(guard, data => {
      data.entries[0].favorite = true
    }), {code:'EIO'}))
    const [entry] = guardedCatalogV2(guard, () => false).entries
    assert.equal(entry.favorite, true)
    assert.equal(entry.importId, staged.operation)
    assert.equal(info(f.pending), undefined)
  } finally { guard.close() }
})

test('interrupted copy recovery keeps the managed ROM and exact position referenced by a game save', async t => {
  const f = await fixture(t)
  const initial = {...savedMoment(expectedBuild,7),game}
  const positions = positionReader(expectedBuild)
  recordOpenV2(f.lock,{key,order:1,visibility:0},{path:f.path,playedAt:10,initial},positions)
  const before = ownedIndexesV2(f.lock)
  f.stage()
  fs.renameSync(read(f.journal).record.stage,f.path)
  const inode = info(f.path).ino
  f.lease.close()
  for (let attempt=0;attempt<2;attempt++) {
    const writer = await openWriter(f.root)
    try {
      const lock = writer.claim({games:[game]}).sessions.get(key)
      assert.deepEqual(ownedIndexesV2(lock),before)
      assert.deepEqual(positions.read(lock.dir,before.current).payloads,initial.payloads)
      assert.equal(info(f.path).ino,inode)
      assert.deepEqual(bytes(f.path),rom)
      assert.equal(info(f.journal),undefined)
      assert.equal(peekCatalogV2(f.root).target,null)
    } finally { writer.close() }
  }
})

test('a sealed journal cannot redirect deletion or invent a private stage', async t => {
  const f = await fixture(t)
  f.stage()
  const original = read(f.journal).record
  const outside = join(f.root,'elsewhere.gba')
  fs.renameSync(original.stage,outside)
  f.lease.close()
  for (const change of [{path:outside},{stage:outside,identity:{...original.identity,path:outside}},
    {key:'gba/'+'0'.repeat(64)},{phase:'unknown'},{existed:'false'}]) {
    const record = {...original,...change}
    const sealed = JSON.stringify({record,checksum:checksum(JSON.stringify(record))})
    fs.writeFileSync(f.journal,sealed)
    const writer = await openWriter(f.root)
    try { assert.throws(() => writer.claim({games:[game]}),{code:'ERECOVERY'}) }
    finally { writer.close() }
    assert.deepEqual(bytes(outside),rom)
    assert.equal(bytes(f.journal).toString(),sealed)
  }
})

test('recovery needs both matching operations before installing either catalog copy', async t => {
  const f = await fixture(t)
  const staged = f.stage()
  during('renameSync',rename => (from,to) => {
    if (to === f.primary) fail()
    rename(from,to)
  }, () => assert.throws(() => staged.publish(add),{code:'EIO'}))
  f.lease.close()
  const {checksum:seal,...body} = read(f.pending)
  assert.equal(checksum(JSON.stringify(body)),seal)
  const other = {...body,operation:'a'.repeat(32)}
  fs.writeFileSync(f.pending,JSON.stringify({...other,checksum:checksum(JSON.stringify(other))}))
  const before = f.snapshot()
  for (let attempt=0;attempt<2;attempt++) {
    const lease = await openWriter(f.root)
    try { assert.throws(() => lease.claim({games:[game]}),{code:'ERECOVERY'}) }
    finally { lease.close() }
    assert.deepEqual(f.snapshot(),before)
  }
})

test('replacing a journal with identical bytes invalidates the original recovery owner', async t => {
  const f = await fixture(t)
  f.stage()
  const intent = readImportIntent(f.lease,f.lock)
  const before = bytes(f.journal)
  replace(f.journal,before)
  assert.throws(intent.current,{code:'ERECOVERY'})
  assert.throws(intent.retire,{code:'ERECOVERY'})
  assert.deepEqual(bytes(f.journal),before)
})
