import assert from 'node:assert/strict'
import {spawnSync} from 'node:child_process'
import fs from 'node:fs'
import {basename, dirname, join} from 'node:path'
import {test} from 'node:test'
import {gameKey, libraryEntryV2} from '../../src/data/library/catalog-records.mjs'
import {editCatalogV2, peekCatalogV2} from '../../src/data/library/catalog.mjs'
import {managedRomPath, verifyManagedOwnership} from '../../src/data/library/managed.mjs'
import {inventoryTree} from '../../src/data/upgrade/inventory.mjs'
import {openWriter} from '../../src/data/upgrade/replay.mjs'
import {lockGuard} from '../../src/data/lock.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {gba} from '../../src/systems/profile.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

// Kill only the child. An injected exception would run the importer's cleanup.
// Include named fs imports (the catalog marker) and Darwin's exclusive renames.
const writer = String.raw`
  import fs from 'node:fs'
  import {syncBuiltinESMExports} from 'node:module'
  import {basename} from 'node:path'
  import {addImportedGame} from './src/data/library/import.mjs'
  import {stageManagedImport} from './src/data/library/managed.mjs'
  import {openWriter} from './src/data/upgrade/replay.mjs'
  import {gba} from './src/systems/profile.mjs'

  const [source, cut, action] = process.argv.slice(1)
  const rom = fs.readFileSync(source)
  const game = gba.identify(rom)
  const lease = await openWriter(process.env.TAMES_HOME)
  const [lock] = lease.claim({games:[game]}).sessions.values()
  const trace = []
  let operation
  const report = () => fs.writeSync(1, JSON.stringify({trace, operation}))
  function edge(name) {
    trace.push(name)
    if (cut !== name && Number(cut) !== trace.length) return
    report()
    process.kill(process.pid, 'SIGKILL')
  }
  function around(name, call) {
    edge('before ' + name)
    const result = call()
    edge('after ' + name)
    return result
  }
  const {openSync, writeFileSync, fsyncSync, renameSync, unlinkSync} = fs
  fs.openSync = (path, flags, ...args) => {
    const create = flags & fs.constants.O_CREAT
    if (create && basename(path) === '.import-next') edge('before journal')
    const fd = openSync(path, flags, ...args)
    if (create && path.endsWith('.gba')) edge('created stage')
    return fd
  }
  fs.writeFileSync = (fd, bytes, ...args) => {
    writeFileSync(fd, bytes, ...args)
    if (bytes === rom) return edge('wrote ROM')
    const {record, kind} = JSON.parse(bytes)
    if (record.phase) operation = record.operation
    edge('wrote ' + (record.phase ?? kind ?? 'catalog'))
  }
  fs.fsyncSync = fd => around(fs.fstatSync(fd).isDirectory() ? 'sync dir' : 'sync file', () => fsyncSync(fd))
  fs.renameSync = (from, to) => around('rename ' + basename(to), () => renameSync(from, to))
  fs.unlinkSync = path => around('unlink ' + (path.endsWith('.gba') ? 'stage' : basename(path)), () => unlinkSync(path))
  syncBuiltinESMExports()
  const get = process.getBuiltinModule
  process.getBuiltinModule = name => {
    const mod = get(name)
    if (name !== 'node:ffi') return mod
    return {dlopen(...args) {
      const lib = mod.dlopen(...args)
      return {functions:{renamex_np(from, to, flags) {
        const target = basename(to.toString('utf8', 0, to.length - 1))
        return around('install ' + (target.endsWith('.gba') ? 'ROM' : target),
          () => lib.functions.renamex_np(from, to, flags))
      }}}
    }}
  }
  const staged = stageManagedImport(lease, lock, {game, rom})
  if (action === 'cancel') staged.cancel()
  else staged.publish((data, fields) => { addImportedGame(data, fields, 'Demo', true, 42) })
  lease.close()
  report()
`

const inode = path => fs.lstatSync(path, {bigint:true}).ino
const read = path => JSON.parse(fs.readFileSync(path))

async function home(t) {
  const f = storageFixture(t)
  const root = fs.realpathSync(f.dir)
  fs.chmodSync(root, 0o700)
  const writerLease = await openWriter(root)
  writerLease.close()
  // Prepare the home once. Each run imports a distinct, previously unseen game.
  let serial = 0
  return (cut, {reuse = false, action = 'publish'} = {}) => {
    const rom = testRom()
    rom.writeUInt32LE(++serial, rom.length - 4)
    const game = gba.identify(rom)
    const key = gameKey(game)
    const copy = managedRomPath(root, game)
    const source = join(f.root, serial + '.gba')
    fs.writeFileSync(source, rom)
    if (reuse) fs.writeFileSync(copy, rom, {mode:0o600})
    const original = reuse ? inode(copy) : null
    const before = peekCatalogV2(root)
    const files = fs.readdirSync(dirname(copy))
    const journal = join(root, 'games', key, 'import.json')
    const pending = join(root, 'catalog.pending.json')
    const args = ['--experimental-ffi', '--input-type=module', '-e', writer, source, String(cut), action]
    const result = spawnSync(process.execPath, args, {
      cwd:join(import.meta.dirname, '../..'), env:f.env, encoding:'utf8', timeout:15000
    })
    if (cut) assert.equal(result.signal, 'SIGKILL', result.stderr || String(cut))
    else assert.equal(result.status, 0, result.stderr)
    return {root, game, key, copy, source, rom, before, original, files, journal, pending,
      ...JSON.parse(result.stdout)}
  }
}

async function reopen(f, blocked = false) {
  const lease = await openWriter(f.root)
  try {
    const claim = () => lease.claim({games:[f.game]}).sessions.get(f.key)
    if (blocked) assert.throws(claim, {code:'ERECOVERY'})
    else claim().assertHeld()
  } finally { lease.close() }
}

async function retry(f, blocked = false) {
  const evidence = blocked && inventoryTree(f.root)
  await reopen(f, blocked)
  const first = inventoryTree(f.root)
  if (blocked) assert.deepEqual(first, evidence)
  else {
    assert.deepEqual(fs.readdirSync(dirname(f.journal)), ['session.lock'])
    assert.equal(fs.existsSync(f.pending), false)
    assert.deepEqual(fs.readdirSync(f.root).filter(name => name.startsWith('.catalog-')), [])
    const primary = fs.readFileSync(join(f.root, 'library.json'))
    assert.deepEqual(fs.readFileSync(join(f.root, 'library.backup.json')), primary)
  }
  await reopen(f, blocked)
  assert.deepEqual(inventoryTree(f.root), first)
  assert.deepEqual(fs.readFileSync(f.source), f.rom)
}

const decision = 'after install catalog.pending.json'
const retirement = 'before unlink import.json'

for (const reuse of [false, true]) test('replay every import boundary twice with a ' +
  (reuse ? 'reused' : 'new') + ' ROM', async t => {
  const run = await home(t)
  const {trace} = run(0, {reuse})
  const committed = trace.indexOf(decision)
  const required = ['wrote preparing', 'wrote ready', 'after install import.json', 'after rename import.json',
    'after sync file', 'after sync dir', 'wrote managed-import', decision, 'after rename library.json',
    'after rename library.backup.json', 'after unlink catalog.pending.json', retirement]
  if (!reuse) required.push('created stage', 'wrote writing', 'wrote ROM', 'after install ROM')
  for (const edge of required) assert.ok(trace.includes(edge), edge)

  for (const [i, edge] of trace.entries()) {
    try {
      const f = run(i + 1, {reuse})
      assert.deepEqual(f.trace, trace.slice(0, i + 1))
      // Creation alone cannot prove which inode belongs to this operation.
      if (!reuse && i >= trace.indexOf('created stage') && i < trace.indexOf('wrote writing')) {
        const {record} = read(f.journal)
        assert.equal(record.identity, null)
        assert.equal(fs.statSync(record.stage).size, 0)
        await retry(f, true)
        continue
      }
      const expected = i < committed ? f.before :
        read(fs.existsSync(f.pending) ? f.pending : join(f.root, 'library.json')).record
      const id = f.original ?? (i >= committed ? inode(f.copy) : null)
      await retry(f)
      const catalog = peekCatalogV2(f.root)
      assert.deepEqual(catalog, expected)
      if (i >= committed) {
        assert.equal(catalog.revision, f.before.revision + 1)
        assert.equal(catalog.entries.length, f.before.entries.length + 1)
        const row = catalog.entries.find(entry => gameKey(entry.game) === f.key)
        assert.ok(f.operation)
        assert.equal(row.importId, f.operation)
        assert.equal(row.path, f.copy)
        assert.equal(row.hidden, false)
        assert.equal(catalog.views.gba.selectedKey, f.key)
        assert.equal(verifyManagedOwnership(f.root, row).verified, !reuse)
        if (reuse) assert.equal(row.managedCopy, null)
        else f.files.push(basename(f.copy))
      }
      assert.deepEqual(fs.readdirSync(dirname(f.copy)).sort(), f.files.sort())
      if (id !== null) {
        assert.equal(inode(f.copy), id)
        assert.deepEqual(fs.readFileSync(f.copy), f.rom)
      }
    } catch (cause) { throw Error('Cut ' + (i + 1) + ' ' + edge, {cause}) }
  }
})

test('replay keeps a replaced stage or destination and blocks both claims', async t => {
  for (const [cut, reuse] of [['before install ROM'], ['after install ROM'], [decision], [decision, true],
    ['after rename library.json'], [retirement]]) {
    const run = await home(t)
    const f = run(cut, {reuse})
    const {record} = read(f.journal)
    const file = cut === 'before install ROM' ? record.stage : f.copy
    fs.writeFileSync(file + '.new', f.rom, {mode:0o600})
    fs.renameSync(file + '.new', file)
    assert.notEqual(String(inode(file)), record.identity.inode)
    await retry(f, true)
  }
})

test('changed bytes on the recorded inode never authorize cleanup or publication', async t => {
  for (const cut of ['after install ROM', decision]) {
    const run = await home(t)
    const f = run(cut)
    fs.writeFileSync(f.copy, 'changed')
    assert.equal(String(inode(f.copy)), read(f.journal).record.identity.inode)
    await retry(f, true)
  }
})

test('an unrelated catalog stage is never swept, and a substituted one blocks the import', async t => {
  const run = await home(t)
  const f = run('wrote managed-import')
  const stage = join(f.root,'.catalog-' + f.operation)
  const other = join(f.root,'.catalog-unrelated')
  const saved = fs.readFileSync(stage)
  fs.writeFileSync(other,'keep',{mode:0o600})
  fs.writeFileSync(stage,'changed')
  await retry(f,true)
  fs.writeFileSync(stage,saved)
  await reopen(f)
  assert.equal(fs.readFileSync(other,'utf8'),'keep')
  assert.equal(fs.existsSync(stage),false)
  assert.equal(fs.existsSync(f.copy),false)
  assert.deepEqual(peekCatalogV2(f.root),f.before)
})

test('a newer unproven reference prevents removal of the interrupted copy', async t => {
  const run = await home(t)
  const f = run('after install ROM')
  const lease = await openWriter(f.root)
  try {
    await editCatalogV2(lease, data => {
      data.entries.push(libraryEntryV2(f.game, f.copy, data.revision + 1, {ordinal:1}))
    })
  } finally { lease.close() }
  await retry(f, true)
})

test('busy catalog releases the game and defers the same interrupted decision', async t => {
  const run = await home(t)
  const f = run(decision)
  const owner = await openWriter(f.root)
  const guard = lockGuard(owner,'catalog')
  try {
    const before = inventoryTree(f.root)
    await assert.rejects(reopen(f),{code:'EBUSY'})
    assert.deepEqual(inventoryTree(f.root),before)
  } finally { guard.close(); owner.close() }
  await retry(f)
  assert.equal(peekCatalogV2(f.root).entries[0].importId,f.operation)
})

test('retiring a completed import preserves a later edit and never revives a hidden game', async t => {
  const run = await home(t)
  const f = run(retirement)
  const lease = await openWriter(f.root)
  try {
    await editCatalogV2(lease, data => {
      Object.assign(data.entries[0], {title:'Edited', favorite:true, hidden:true, visibility:data.revision + 1})
    })
  } finally { lease.close() }
  const edited = peekCatalogV2(f.root)
  const id = inode(f.copy)
  await retry(f)
  assert.deepEqual(peekCatalogV2(f.root), edited)
  assert.equal(inode(f.copy), id)
})

test('interrupted cancellation leaves no intent or private stage', async t => {
  const run = await home(t)
  const {trace} = run(0, {action:'cancel'})
  const start = trace.indexOf('before unlink stage')
  assert.ok(start >= 0 && trace.indexOf(retirement) > start)
  for (let i = start; i < trace.length; i++) {
    const f = run(i + 1, {action:'cancel'})
    assert.deepEqual(f.trace, trace.slice(0, i + 1))
    await retry(f)
    assert.deepEqual(peekCatalogV2(f.root), f.before)
    assert.deepEqual(fs.readdirSync(dirname(f.copy)), [])
  }
})
