import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {execFileSync} from 'node:child_process'
import {existsSync, rmSync, symlinkSync, writeFileSync} from 'node:fs'
import {attach} from '../fixtures/v1-attach.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

test('static preview resumes v1 scene state with no native core or test imports', t => {
  const f = storageFixture(t)
  const old = attach('--preview', f)
  old.ui.scene = 1
  old.ui.layout = 'Fill'
  old.ui.hideHud = true
  old.save()
  old.close()
  const source = new URL('../../src/diagnostics/player.mjs',import.meta.url)
  execFileSync(process.execPath, ['--input-type=module','-e',`
    import {registerHooks} from 'node:module'
    import assert from 'node:assert/strict'
    registerHooks({resolve(specifier, context, next) {
      const result = next(specifier,context)
      if (result.url.includes('/tests/') || result.url.endsWith('/mgba.mjs') ||
          result.url.endsWith('/mgba/load.mjs') || result.url === 'node:ffi')
        throw Error('Unexpected preview dependency '+result.url)
      return result
    }})
    const {attachPreview} = await import(process.argv[1])
    let time = 0
    const preview = attachPreview({now:() => time})
    assert.deepEqual(preview.ui,{scene:1,layout:'Fill',hideHud:true})
    time = 100
    preview.clock.tick()
    preview.ui.scene = 0
    preview.save()
    preview.close()
  `,source.href], {env:f.env,cwd:f.root,timeout:10000})
  const resumed = attach('--preview', f)
  try {
    assert.equal(resumed.ui.scene,0)
    assert.equal(resumed.clock.frames,5)
  } finally { resumed.close() }
})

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
