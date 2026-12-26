import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync, writeFileSync} from 'node:fs'
import {storageFixture} from './fixtures/storage.mjs'

function seed(t) {
  const fixture = storageFixture(t)
  writeFileSync(join(fixture.dir, 'checkpoint'), 'old')
  writeFileSync(join(fixture.dir, 'cartridge.srm'), Buffer.from([0xff, 0, 42]))
  return fixture
}

for (const when of ['before', 'after']) {
  test('writer killed ' + when + ' rename preserves complete files', async t => {
    const f = seed(t)
    const originals = f.snapshot()
    const child = f.writer({when})
    assert.deepEqual(await child.next(), {operation: 'renameSync', when, occurrence: 1,
      HOME: f.root, TAMES_HOME: f.dir, TERMGBA_HOME: f.dir})
    assert.equal((await child.kill()).signal, 'SIGKILL')
    const files = new Map(f.snapshot())
    for (const [name, bytes] of originals) {
      const published = when === 'after' && name === 'checkpoint'
      assert.deepEqual(files.get(name), published ? Buffer.from('new') : bytes)
      files.delete(name)
    }
    if (when === 'before') {
      assert.equal(files.size, 1)
      const [[path, bytes]] = files
      assert.match(path, /^checkpoint\..+\.tmp$/)
      assert.equal(bytes.toString(), 'new')
    } else assert.equal(files.size, 0)

    const retry = f.writer({text: 'retry'})
    await retry.next()
    retry.resume()
    assert.deepEqual(await retry.next(), {saved: true})
    assert.equal((await retry.done).code, 0)
    assert.equal(readFileSync(join(f.dir, 'checkpoint'), 'utf8'), 'retry')
  })
}

test('write and rename failures preserve all original bytes and clean temporary files', async t => {
  const f = seed(t)
  const before = f.snapshot()
  for (const [operation, when, error] of [['writeFileSync', 'before', 'ENOSPC'],
    ['writeFileSync', 'after', 'EIO'], ['renameSync', 'before', 'EIO']]) {
    const writer = f.writer({operation, when, error})
    assert.deepEqual(await writer.next(), {saved: false, code: error})
    assert.equal((await writer.done).code, 0)
    assert.deepEqual(f.snapshot(), before)
  }
})

test('two writers can be released in a chosen order without sleeps', async t => {
  const f = seed(t)
  const a = f.writer({text: 'A'})
  const b = f.writer({text: 'B'})
  await Promise.all([a.next(), b.next()])
  for (const [writer, text] of [[b, 'B'], [a, 'A']]) {
    writer.resume()
    assert.deepEqual(await writer.next(), {saved: true})
    assert.equal((await writer.done).code, 0)
    assert.equal(readFileSync(join(f.dir, 'checkpoint'), 'utf8'), text)
  }
})
