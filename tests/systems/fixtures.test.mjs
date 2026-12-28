import assert from 'node:assert/strict'
import {hash} from 'node:crypto'
import {test} from 'node:test'
import {inspectFile} from '../../scripts/inspect-content.mjs'
import {handheld, handheldLog} from '../fixtures/handhelds.mjs'

test('the three raw headers have exact bank counts, blank artwork and valid checksums', () => {
  assert.deepEqual(handheld(), handheld({model: 'dmg', type: 0, romSize: 0, ramSize: 0}))
  for (const [model, flag] of [['dmg', 0], ['cgb', 0xc0], ['dual', 0x80]]) {
    const rom = handheld({model, type: 0x10, romSize: 1, ramSize: 3})
    assert.equal(rom.length, 4 * 16384)
    assert.deepEqual([...rom.subarray(0x100, 0x104)], [0xf3, 0xc3, 0x50, 1])
    assert.ok(rom.subarray(0x104, 0x134).every(byte => byte === 0))
    assert.equal(rom[0x143], flag)
    assert.deepEqual([...rom.subarray(0x147, 0x14a)], [0x10, 1, 3])
    const sum = bytes => bytes.reduce((n, byte) => n + byte, 0)
    assert.equal((sum(rom.subarray(0x134, 0x14e)) + 25) & 255, 0)
    assert.equal(rom.readUInt16BE(0x14e), (sum(rom) - rom[0x14e] - rom[0x14f]) & 65535)
  }
})

test('fixture bytes are reproducible for plain, MBC1, MBC3 clock and maximum MBC5 cartridges', () => {
  for (const [options, digest] of [
    [{}, '225dc65683710096e0fb1450ac38dd0e43fd2df7b1effbec0609cacb1c78b7f2'],
    [{model: 'cgb'}, 'a09707bbaa34a8a48dc1cc93bf0a30dfd766f203e424778514bff5d40cd90c31'],
    [{model: 'dual', type: 3, romSize: 6, ramSize: 3},
      'ae33351a5172096eead96f0d79046e7b13501d5b42135057dff0298d7cffa2a6'],
    [{model: 'dual', type: 0x10, romSize: 1, ramSize: 3},
      'bcf903bec593732204abce16490c11731ecafefad88c7c818861c12be31cd004'],
    [{model: 'cgb', type: 0x1b, romSize: 8, ramSize: 4},
      '771f3e55131b97a89a35392e07aeea8e04008da5c1b17f5762b051d0f3dc20cd']
  ]) {
    const rom = handheld(options)
    assert.equal(rom.length, 32768 * 2 ** (options.romSize ?? 0))
    assert.equal(hash('sha256', rom), digest)
    assert.deepEqual(handheld(options), rom)
  }
})

test('raw mapper bytes survive for negative probes without truncation or unbounded sizes', () => {
  assert.equal(handheld({type: 0xff})[0x147], 0xff)
  for (const options of [{model: 'wrong'}, {romSize: 9}, {romSize: -1}, {romSize: 1.5},
    {type: 256}, {ramSize: '3'}]) assert.throws(() => handheld(options), /fixture header/)
})

test('WRAM identifies the running model and preserves chronological inputs and bus reads', () => {
  const wram = Buffer.alloc(0x6400).subarray(0x4400)
  assert.throws(() => handheldLog(wram), /not ready/)
  wram.set([2, 0, 0, 0, 128, 1])
  wram.set([1, 128], 4096)
  assert.deepEqual(handheldLog(wram), {count: 2, model: 'dmg', buttons: 128,
    samples: [1, 128], banks: [], clock: null})
  wram.writeUInt32LE(65538)
  wram.set([0x11, 2, 1, 59, 58, 23, 255, 0xc1], 5)
  wram.set([0x40, 0xbf, 0x41, 0xbe], 16)
  wram[4098] = 2
  const log = handheldLog(wram)
  assert.equal(log.model, 'cgb')
  assert.equal(log.count, 65538)
  assert.equal(log.samples.length, 4096)
  assert.equal(log.samples[0], 2)
  assert.deepEqual(log.samples.slice(-2), [1, 128])
  assert.deepEqual(log.banks, [[0x40, 0xbf], [0x41, 0xbe]])
  assert.deepEqual(log.clock, {seconds: 59, minutes: 58, hours: 23, days: 511, halt: true, carry: true})
})

test('source, native and release scans reject emitted and embedded handheld programs', () => {
  for (const model of ['dmg', 'cgb', 'dual']) {
    const rom = handheld({model})
    const embedded = Buffer.concat([Buffer.from('unrelated prefix'), rom])
    const literal = Buffer.from("const data = '" + rom.toString('base64') + "'")
    for (const scope of ['source', 'native', 'archive']) {
      for (const bytes of [rom, embedded, literal])
        assert.throws(() => inspectFile(scope, 'other.mjs', bytes), /Embedded GB game/)
    }
  }
})
