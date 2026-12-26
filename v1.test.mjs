import {test} from 'node:test'
import assert from 'node:assert/strict'
import {join} from 'node:path'
import {readFileSync} from 'node:fs'
import {attach} from './player.mjs'
import {gba} from './host/profile.mjs'
import {createV1, frameClock, inputs, sample} from './fixtures/v1.mjs'

for (const style of [0, 1, 2, 3]) {
  test(`v1 style ${style} resumes and persists subsequent cartridge writes`, async t => {
    const {dir, path, id, prefs, saved, trace} = await createV1(t, style)
    const read = name => readFileSync(join(dir, name))
    assert.deepEqual(JSON.parse(read('last.json')), {id, path})
    const checkpoint = JSON.parse(read(id + '.json'))
    assert.equal(checkpoint.version, 1)
    for (const [key, value] of Object.entries(prefs)) assert.equal(checkpoint[key], value)
    assert.deepEqual(read(id + '.srm'), saved.ram)
    assert.equal(saved.frames, 24)
    assert.equal(saved.ram[1], 1) // fixture boot counter

    const clock = frameClock(gba.bindings.a)
    const resumed = attach('--resume', {dir, now: clock.now})
    try {
      assert.equal(Object.hasOwn(resumed.ui, 'style'), false)
      assert.deepEqual(sample(resumed), saved)
      for (const key of ['layout', 'smooth', 'hideHud', 'muted', 'volume'])
        assert.equal(resumed.ui[key], prefs[key])
      for (const [i, pressed] of inputs.entries()) {
        clock.step(resumed, pressed)
        const actual = sample(resumed)
        assert.equal(actual.frames, saved.frames + i + 1)
        assert.deepEqual(actual, trace[i])
        assert.equal(actual.pixels[actual.ram[0] * 240], pressed ? 0xffba18 : 0x4afbbd)
      }
      resumed.save()
      assert.equal(JSON.parse(read(id + '.json')).style, 0)
    } finally {
      resumed.close()
    }
    const expected = trace.at(-1)
    assert.notEqual(expected.ram[0], saved.ram[0])
    assert.deepEqual(read(id + '.srm'), expected.ram)
    const reopened = attach(path, {dir, now: clock.now})
    try { assert.deepEqual(sample(reopened), expected) }
    finally { reopened.close() }
  })
}
