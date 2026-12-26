import assert from 'node:assert/strict'
import {test} from 'node:test'
import {inflateRawSync} from 'node:zlib'
import {cartridges, cartridgeRom} from './fixtures/cartridges.mjs'
import {keypadLog, keypadRom} from './fixtures/keypad.mjs'
import {mgba, openGame} from './mgba.mjs'
import {testRom} from './test-rom.mjs'

for (const {id, type, size} of cartridges) {
  test(id + ' detects the actual device and separates restart from exact resume', () => {
    const rom = cartridgeRom(id)
    const game = openGame(rom)
    let saved, position, memory, next, nextMemory
    const flash = id.startsWith('flash')
    try {
      game.run(14, 0)
      position = game.pixels.slice()
      saved = game.checkpoint()
      // The pinned version 11 state records the detected device at 0x2e0.
      // This distinguishes 128 KiB flash from an undetected maximum buffer.
      const raw = inflateRawSync(Buffer.from(saved.state, 'base64'), {maxOutputLength: 4 << 20})
      assert.equal(raw.readUInt32LE(0), 0x0100000b)
      assert.equal(raw.readInt8(0x2e0), type)
      memory = game.ram()
      assert.equal(memory.length, size)
      if (size) {
        assert.equal(memory[0], flash ? 0xfe : 1)
        assert.equal(memory[1], 0xff)
        assert.equal(memory.at(-1), size === 131072 ? 0x93 : 0x6d)
      }
      if (size === 131072) {
        assert.equal(memory[65535], 0x6d)
        assert.equal(memory[65536], 0xa5)
      }
      if (id.startsWith('eeprom'))
        assert.deepEqual([...memory.subarray(-8)], [8, 9, 10, 11, 12, 13, 14, 0x6d])

      game.run(2, 1 << 8)
      next = game.pixels.slice()
      nextMemory = game.ram()
      if (size) assert.equal(nextMemory[1], 0x3c)
      else assert.notEqual(next[3], position[3])
      game.reset()
      game.run(7, 0)
      assert.notEqual(game.pixels[1], position[1])
      if (size) {
        assert.equal(game.ram()[0], flash ? 0xfc : 2)
        assert.equal(game.ram()[1], 0x3c)
      }
    } finally { game.close() }

    const resumed = openGame(rom, saved)
    try {
      assert.deepEqual(resumed.pixels, position)
      assert.deepEqual(resumed.ram(), memory)
      resumed.run(2, 1 << 8)
      assert.deepEqual(resumed.pixels, next)
      assert.deepEqual(resumed.ram(), nextMemory)
    } finally { resumed.close() }
  })
}

test('each VBlank logs one complete ten-bit KEYINPUT value, including separate shoulders', () => {
  const player = mgba.open(keypadRom())
  try {
    player.step()
    player.step()
    const initial = keypadLog(player.readMemory())
    const buttons = ['a', 'b', 'select', 'start', 'right', 'left', 'up', 'down', 'r', 'l']
    const trace = []
    for (const [bit, button] of buttons.entries()) {
      player.step([button])
      player.step()
      trace.push(1 << bit, 0)
    }
    player.step(['r', 'l'])
    player.step(buttons)
    trace.push(768, 1023)
    const {samples, count} = keypadLog(player.readMemory())
    assert.equal(count, initial.count + trace.length)
    assert.deepEqual(samples.slice(initial.count), trace)
  } finally { player.close() }
})

test('new fixture generation is deterministic and leaves the original v1 cartridge untouched', () => {
  const original = testRom()
  assert.deepEqual(cartridgeRom('flash128'), cartridgeRom('flash128'))
  assert.deepEqual(keypadRom(), keypadRom())
  assert.deepEqual(testRom(), original)
  assert.throws(() => cartridgeRom('unknown'), /Unknown test/)
})
