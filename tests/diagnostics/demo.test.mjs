import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {existsSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {attach} from '../../src/diagnostics/player.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

function play(arg, dir, ms = 100) {
  let now = 0
  const session = attach(arg, {dir, now: () => now})
  try {
    now = ms
    session.clock.tick()
    session.save()
    return {id: session.id, frames: session.clock.frames, ram: session.game?.ram()}
  } finally {
    session.close()
  }
}

function personalFiles(fixture) {
  return fixture.snapshot().filter(([name]) => !name.startsWith('demos/'))
}

test('an identical local copy stays personal across both demos and a missing checkpoint', t => {
  const f = storageFixture(t)
  const {root, dir} = f
  const path = join(root, 'My copy.gba')
  writeFileSync(path, testRom())
  const original = play(path, dir)
  const before = personalFiles(f)
  for (const flag of ['--test-rom', '--preview']) {
    const first = play(flag, dir, 50)
    assert.notEqual(first.id, original.id)
    assert.equal(play(flag, dir, 0).frames, first.frames)
    assert.deepEqual(personalFiles(f), before)
  }
  for (const arg of [undefined, '--resume']) {
    const player = attach(arg, {dir})
    try {
      assert.equal(player.id, original.id)
      assert.equal(player.clock.frames, original.frames)
      assert.deepEqual(player.game.ram(), original.ram)
    } finally { player.close() }
  }
  rmSync(join(dir, original.id + '.json'))
  const orphan = personalFiles(f)
  play('--test-rom', dir)
  play('--preview', dir)
  for (const arg of [path, undefined, '--resume']) {
    assert.throws(() => attach(arg, {dir}), /Missing checkpoint/)
    assert.deepEqual(personalFiles(f), orphan)
  }
})

test('demo-only history does not create a personal save, pointer or lock', t => {
  const f = storageFixture(t)
  for (const flag of ['--preview', '--test-rom']) {
    play(flag, f.dir)
    assert.equal(attach(undefined, f), null)
    assert.throws(() => attach('--resume', f), /No personal game/)
    assert.deepEqual(personalFiles(f), [])
  }
})

test('an ambiguous v1 demo pointer cannot claim an existing digest or rewrite history', t => {
  const f = storageFixture(t)
  const path = join(f.root, 'Identical.gba')
  writeFileSync(path, testRom())
  const original = play(path, f.dir)
  for (const flag of ['--test-rom', '--preview']) {
    const id = flag === '--preview' ? 'preview' : original.id
    writeFileSync(join(f.dir, 'last.json'), JSON.stringify({id, path: flag}))
    const before = personalFiles(f)
    assert.equal(attach(undefined, f), null)
    assert.throws(() => attach('--resume', f), /No personal game/)
    play(flag, f.dir)
    assert.deepEqual(personalFiles(f), before)
    const restored = attach(path, f)
    try { assert.deepEqual(restored.game.ram(), original.ram) }
    finally { restored.close() }
    assert.deepEqual(personalFiles(f), before)
  }
})

test('a redirected demo folder cannot claim a personal storage location', t => {
  const {root, dir} = storageFixture(t)
  symlinkSync(root, join(dir, 'demos'))
  assert.throws(() => attach('--test-rom', {dir}), {code: 'EEXIST'})
  assert.equal(existsSync(join(root, 'stripe-v1')), false)
})
