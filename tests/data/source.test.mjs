import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {createHash} from 'node:crypto'
import fs from 'node:fs'
import {join} from 'node:path'
import test from 'node:test'
import {cancelSource, confirmSource, inspectSource, withSource} from '../../src/data/library/source.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {gba, systemProfile} from '../../src/systems/profile.mjs'
import {createRegistry, gbaDescriptor} from '../../src/systems/registry.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const changed = {code: 'ESTALE', message: 'The file changed. Choose it again.'}
const expired = {code: 'ESTALE', message: 'Inspect the game again before confirming.'}
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function fixture(t) {
  const {root: folder, snapshot} = storageFixture(t)
  const root = fs.realpathSync.native(folder)
  function put(name, bytes = testRom()) {
    const path = join(root, name)
    fs.writeFileSync(path, bytes)
    return path
  }
  return {root, put, snapshot}
}

test('plain preview retains only a description and confirms all bytes once', async t => {
  const {put, snapshot} = fixture(t)
  const bytes = testRom()
  bytes[bytes.length - 1] ^= 1
  const path = put('- game.GBA', bytes)
  const open = t.mock.method(fs, 'openSync')
  const read = fs.readSync
  t.mock.method(fs, 'readSync', (fd, buffer, at, count, offset) =>
    read(fd, buffer, at, Math.min(count, 513), offset))
  const token = await inspectSource(path, {system: gba.id})
  const game = {system: gba.id, digest: digest(bytes)}
  assert.deepEqual(token, {path, game, bytes: bytes.length, consoleName: gba.name})
  assert.ok(Object.isFrozen(token) && Object.isFrozen(token.game))
  await assert.rejects(confirmSource({...token}), expired)
  const first = confirmSource(token)
  await assert.rejects(confirmSource(token), expired)
  assert.deepEqual(await first, {...token, rom: bytes})
  await assert.rejects(confirmSource(token), expired)
  assert.equal(open.mock.callCount(), 2)
  for (const {arguments: [name, flags], result: fd} of open.mock.calls) {
    assert.equal(name, path)
    assert.equal(flags, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
    assert.throws(() => fs.fstatSync(fd), {code: 'EBADF'})
  }
  assert.deepEqual(snapshot(), [])
  assert.deepEqual(fs.readFileSync(path), bytes)
})

test('directory links preserve filesystem lookup, final links and special files are refused', async t => {
  const {root, put} = fixture(t)
  const path = put('game.gba')
  fs.mkdirSync(join(root, 'sub', 'child'), {recursive: true})
  const alias = join(root, 'alias')
  fs.symlinkSync(join(root, 'sub', 'child'), alias)
  const bytes = testRom()
  bytes[bytes.length - 1] = 1
  put('sub/game.gba', bytes)
  const linked = await inspectSource(alias + '/../game.gba')
  assert.equal(linked.game.digest, digest(bytes))
  assert.equal(cancelSource(linked), true)
  await assert.rejects(confirmSource(linked), expired)

  const final = join(root, 'link.gba'), fifo = join(root, 'pipe.gba')
  fs.symlinkSync(path, final)
  execFileSync('mkfifo', [fifo])
  fs.mkdirSync(join(root, 'dir.gba'))
  const open = t.mock.method(fs, 'openSync')
  await assert.rejects(inspectSource(final), {code: 'ELOOP', message: 'Choose the original file instead of a link.'})
  for (const file of [fifo, join(root, 'dir.gba')])
    await assert.rejects(inspectSource(file), {code: 'EINVAL', message: 'Choose a regular file.'})
  for (const file of [join(root, 'missing.gba'), join(path, 'child.gba')])
    await assert.rejects(inspectSource(file), {code: 'ENOENT', message: 'Path not found.'})
  for (const input of ['', null, path + '\0.gba', '\ud800.gba'])
    await assert.rejects(inspectSource(input), {code: 'EINVAL', message: 'Enter a file path.'})
  assert.equal(open.mock.callCount(), 0)
})

test('plain inspection uses only enabled suffixes and the selected profile header and bounds', async t => {
  const {put} = fixture(t)
  const profile = systemProfile({...gba, id: 'test', extension: '.test', name: 'Test',
    minBytes: 2, maxBytes: 4, probe() { assert.fail('Path reopened by a profile') },
    validate(rom) { if (rom[0] !== 7) throw Error('Invalid test header.') }})
  const registry = createRegistry([gbaDescriptor, {profile, bridge: null, factory: profile.id,
    builds: gbaDescriptor.builds}])
  const path = put('example.TeSt', Buffer.from([7, 8]))
  for (const name of ['game.gb', 'game.gbc', 'game.nes', 'game.gba.zip', 'game.gba.txt', '.gba'])
    await assert.rejects(inspectSource(put(name)), {code: 'EUNSUPPORTED', message: 'Unsupported file type'})
  await assert.rejects(inspectSource(path), {code: 'EUNSUPPORTED'})
  await assert.rejects(inspectSource(path, {registry, system: gba.id}),
    {code: 'EUNSUPPORTED', message: 'Different console (Test)'})
  await assert.rejects(inspectSource(put('real.gba'), {system: 'gb'}),
    {code: 'EUNSUPPORTED', message: 'Unsupported system: gb'})
  for (const size of [profile.minBytes, profile.maxBytes]) {
    const bytes = Buffer.alloc(size, 7)
    fs.writeFileSync(path, bytes)
    const token = await inspectSource(path, {registry, system: profile.id})
    assert.deepEqual(token.game, {system: profile.id, digest: digest(bytes)})
    assert.deepEqual((await confirmSource(token)).rom, bytes)
  }
  fs.writeFileSync(path, Buffer.alloc(3))
  await assert.rejects(inspectSource(path, {registry}), {message: 'Invalid test header.'})
  await assert.rejects(inspectSource(put('invalid.gba', Buffer.alloc(gba.minBytes))),
    {message: 'Invalid GBA header. Select an uncompressed .gba game.'})
  const real = put('limits.gba')
  for (const size of [gba.minBytes, gba.maxBytes]) {
    fs.truncateSync(real, size)
    const token = await inspectSource(real)
    assert.equal(token.bytes, size)
    assert.equal((await confirmSource(token)).rom.length, size)
  }
  const read = t.mock.method(fs, 'readSync')
  for (const [file, system] of [[path, profile], [real, gba]]) {
    for (const size of [system.minBytes - 1, system.maxBytes + 1]) {
      fs.truncateSync(file, size)
      await assert.rejects(inspectSource(file, {registry}), {code: 'ERANGE',
        message: 'Expected a ' + system.extension + ' file from ' + system.minBytes +
          ' through ' + system.maxBytes + ' bytes.'})
    }
  }
  assert.equal(read.mock.callCount(), 0)
})

test('confirmation rejects path, symlink, size, content and timestamp changes without writing', async t => {
  const {put, snapshot} = fixture(t)
  const other = testRom()
  other[other.length - 1] ^= 1
  const replace = [
    path => fs.renameSync(put('identical.gba'), path),
    path => fs.renameSync(put('replacement.gba', other), path),
    path => { fs.renameSync(path, path + '.old'); fs.symlinkSync(path + '.old', path) },
    path => fs.truncateSync(path, gba.minBytes),
    path => { fs.writeFileSync(path, other); fs.utimesSync(path, 2, 2) },
    path => fs.utimesSync(path, 1, 1),
    path => fs.unlinkSync(path)
  ]
  for (const [i, change] of replace.entries()) {
    const path = put(i + '.gba')
    const token = await inspectSource(path)
    change(path)
    const before = fs.existsSync(path) && fs.readFileSync(path)
    await assert.rejects(confirmSource(token), changed)
    await assert.rejects(confirmSource(token), expired)
    assert.deepEqual(fs.existsSync(path) && fs.readFileSync(path), before)
    assert.deepEqual(snapshot(), [])
  }
})

test('unchanged file evidence cannot replace a second full game digest', async t => {
  const {put, snapshot} = fixture(t)
  const path = put('same.gba')
  const token = await inspectSource(path)
  const read = fs.readSync
  t.mock.method(fs, 'readSync', (fd, bytes, at, count, offset) => {
    const n = read(fd, bytes, at, count, offset)
    if (offset + n === token.bytes) bytes[at + n - 1] ^= 1
    return n
  })
  await assert.rejects(confirmSource(token), {code: 'EIDENTITY', message: 'Mismatched game identity.'})
  await assert.rejects(confirmSource(token), expired)
  assert.deepEqual(snapshot(), [])
})

test('a race at open or during a read cannot substitute the descriptor or path', async t => {
  const {put} = fixture(t)
  const path = put('original.gba')
  const open = fs.openSync
  const different = put('other.gba')
  const link = put('link.gba')
  t.mock.method(fs, 'openSync', (name, flags) => {
    fs.renameSync(name, name + '.original')
    fs.symlinkSync(name + '.original', name)
    return open(name, flags)
  }, {times: 1})
  await assert.rejects(inspectSource(link), changed)
  t.mock.method(fs, 'openSync', (_, flags) => open(different, flags), {times: 1})
  const read = fs.readSync
  const calls = t.mock.method(fs, 'readSync')
  await assert.rejects(inspectSource(path), changed)
  assert.equal(calls.mock.callCount(), 0)
  calls.mock.restore()
  for (const replace of [() => fs.renameSync(put('new.gba'), path), () => fs.truncateSync(path, 0)]) {
    t.mock.method(fs, 'readSync', (...args) => {
      const n = read(...args)
      replace()
      return n
    }, {times: 1})
    await assert.rejects(inspectSource(path), changed)
  }
})

test('each range checks descriptor and path independently, including nanosecond timestamps', async t => {
  const {put} = fixture(t)
  const path = put('source.zip')
  for (const method of ['fstatSync', 'lstatSync']) {
    const stat = fs[method]
    for (const field of ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs']) {
      for (const when of ['before', 'after']) {
        await withSource(path, ({read}) => {
          let altered = when === 'before'
          const check = t.mock.method(fs, method, (...args) => {
            const info = stat(...args)
            if (altered) info[field] += 1n
            return info
          })
          const original = fs.readSync
          const io = t.mock.method(fs, 'readSync', (...args) => {
            altered = true
            return original(...args)
          })
          assert.throws(() => read(0, 4), changed)
          assert.equal(io.mock.callCount(), when === 'before' ? 0 : 1)
          check.mock.restore()
          io.mock.restore()
        })
      }
    }
  }
})

test('bounded positional ZIP reads skip a large neighbor and expire with the visit', async t => {
  const {put} = fixture(t)
  const path = put('large.zip', Buffer.from('head'))
  const tail = 512 * 1024 * 1024
  fs.truncateSync(path, tail)
  fs.appendFileSync(path, 'tail')
  const original = fs.readSync
  const io = t.mock.method(fs, 'readSync', (fd, bytes, at, count, offset) =>
    original(fd, bytes, at, Math.min(2, count), offset))
  const source = await withSource(path, async source => {
    const {size, read} = source
    assert.equal(size, tail + 4)
    assert.equal(read(0, 4).toString(), 'head')
    await Promise.resolve()
    assert.equal(read(tail, 4).toString(), 'tail')
    assert.equal(read(size, 0).length, 0)
    for (const [at, count] of [[-1, 1], [0, -1], [0, 0.5], [NaN, 1], [0, Infinity],
      [Number.MAX_SAFE_INTEGER, 2], [size, 1], [0, 128 * 1024 + 1], [0, size]])
      assert.throws(() => read(at, count), {name: 'RangeError', message: 'Invalid source range.'})
    return source
  })
  assert.deepEqual(io.mock.calls.map(call => call.arguments[4]), [0, 2, tail, tail + 2])
  io.mock.restore()
  assert.throws(() => source.read(0, 1), {code: 'EBADF', message: 'Source is closed.'})
  assert.ok(Object.isFrozen(source.stamp))
  const end = await withSource(path, file => file.read(file.size - 65557, 65557), source.stamp)
  assert.equal(end.subarray(-4).toString(), 'tail')
  fs.truncateSync(path, 4)
  await assert.rejects(withSource(path, () => assert.fail('Stale source reused'), source.stamp), changed)
})

test('EOF, rejected visitors and changes after the last read close the descriptor', async t => {
  const {put} = fixture(t)
  const path = put('sample.zip')
  const open = t.mock.method(fs, 'openSync')
  t.mock.method(fs, 'readSync', () => 0, {times: 1})
  await assert.rejects(withSource(path, source => source.read(0, 1)), changed)
  await assert.rejects(withSource(path, async () => { throw Error('Cancelled') }), {message: 'Cancelled'})
  await assert.rejects(withSource(path, async source => {
    source.read(0, 1)
    await Promise.resolve()
    fs.truncateSync(path, 1)
  }), changed)
  for (const call of open.mock.calls) assert.throws(() => fs.fstatSync(call.result), {code: 'EBADF'})
})

test('missing and nonregular paths cannot be disguised by a suffix or a stale stamp', async t => {
  const {root, put} = fixture(t)
  const path = put('size.zip', Buffer.alloc(128 * 1024))
  const alias = join(root, 'alias.zip')
  fs.linkSync(path, alias)
  const stamp = await withSource(path, source => {
    assert.equal(source.read(0, source.size).length, 128 * 1024)
    assert.throws(() => source.read(source.size - 1, 2), RangeError)
    return source.stamp
  })
  const open = t.mock.method(fs, 'openSync')
  await assert.rejects(inspectSource(root), {code:'EINVAL'})
  await assert.rejects(inspectSource(path + '/'), {code:'ENOENT'})
  await assert.rejects(inspectSource(join(root, 'gone.txt')), {code:'ENOENT'})
  await assert.rejects(withSource(path, null), TypeError)
  for (const invalid of [false, 0, '', null, {}, {...stamp, ino:0n}])
    await assert.rejects(withSource(path, assert.fail, invalid), changed)
  await assert.rejects(withSource(alias, assert.fail, stamp), changed)
  assert.equal(open.mock.callCount(), 0)
})

test('confirmation reports a changed selection when a parent becomes a loop or vanishes at open', async t => {
  const {root, put} = fixture(t)
  const file = put('demo.gba')
  const alias = join(root, 'alias')
  fs.symlinkSync(root, alias)
  const token = await inspectSource(join(alias, 'demo.gba'))
  fs.unlinkSync(alias)
  fs.symlinkSync('alias', alias)
  await assert.rejects(confirmSource(token), changed)
  await assert.rejects(inspectSource(join(alias, 'demo.gba')), {code:'ELOOP'})
  for (const code of ['ENOENT', 'ELOOP', 'EACCES']) {
    const next = await inspectSource(file)
    const open = t.mock.method(fs, 'openSync', () => { throw Object.assign(Error(code), {code}) })
    await assert.rejects(confirmSource(next), code === 'EACCES' ? {code} : changed)
    open.mock.restore()
  }
})

test('abort closes the descriptor, consumes the decision and leaves independent previews usable', async t => {
  const {put} = fixture(t)
  const path = put('input.gba')
  const controller = new AbortController()
  const {signal} = controller
  const first = await inspectSource(path), second = await inspectSource(path)
  assert.equal(cancelSource({...first}), false)
  const open = t.mock.method(fs, 'openSync')
  await assert.rejects(withSource(path, async source => {
    source.read(0, 2)
    controller.abort()
    source.read(2, 2)
  }, undefined, {signal}), {name:'AbortError'})
  assert.throws(() => fs.fstatSync(open.mock.calls[0].result), {code:'EBADF'})
  await assert.rejects(confirmSource(first, {signal}), {name:'AbortError'})
  await assert.rejects(confirmSource(first), expired)
  await assert.rejects(inspectSource(path, {signal}), {name:'AbortError'})
  assert.equal(open.mock.callCount(), 1)
  assert.equal(cancelSource(first), false)
  assert.deepEqual((await confirmSource(second)).game, first.game)
})

test('replacing the path with a FIFO at open fails before any read', async t => {
  const {root, put} = fixture(t)
  const path = put('before.gba')
  const fifo = join(root, 'replacement')
  execFileSync('mkfifo', [fifo])
  const open = fs.openSync
  const opened = t.mock.method(fs, 'openSync', (name, flags) => {
    assert.ok(flags & fs.constants.O_NONBLOCK)
    fs.renameSync(fifo, name)
    return open(name, flags)
  })
  const io = t.mock.method(fs, 'readSync')
  await assert.rejects(inspectSource(path), changed)
  assert.equal(io.mock.callCount(), 0)
  assert.throws(() => fs.fstatSync(opened.mock.calls[0].result), {code:'EBADF'})
})
