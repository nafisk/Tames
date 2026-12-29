import assert from 'node:assert/strict'
import fs from 'node:fs'
import {join} from 'node:path'
import {test} from 'node:test'
import {checkBoundary, checkGame, checksum} from '../../src/contracts/records.mjs'
import {gameKey} from '../../src/data/library/catalog-records.mjs'
import {confirmSource, inspectSource, withSource} from '../../src/data/library/source.mjs'
import {readZipGame} from '../../src/data/library/zip-stream.mjs'
import {gb, gbc, inspectGbCartridge} from '../../src/systems/gb-profile.mjs'
import {createRegistry, gbaDescriptor, registry, v2Registry} from '../../src/systems/registry.mjs'
import {expectedSystems} from '../../scripts/verify-release.mjs'
import {archive} from '../fixtures/archive.mjs'
import {handheld} from '../fixtures/handhelds.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const profiles = [gb, gbc]
// Both profiles deliberately share a build. Game identity must still distinguish them.
const build = {...gbaDescriptor.defaultBuild, adapter: 'fixture'}
const local = createRegistry(profiles.map(profile => ({profile, factory: 'fixture', bridge: null, builds: [build]})))

test('both handhelds validate offline with eight buttons and the expected release status', () => {
  assert.deepEqual(registry.ids, ['gba'])
  assert.deepEqual(v2Registry.ids, expectedSystems)
  for (const profile of profiles) {
    assert.deepEqual(profile.buttons, ['up','down','left','right','a','b','start','select'])
    assert.deepEqual([profile.width,profile.height,profile.aspect,profile.fps,profile.sampleRate,profile.channels],
      [160,144,10 / 9,4194304 / 70224,131072,2])
    assert.equal(local.forExtension('GAME' + profile.extension.toUpperCase()).profile, profile)
    assert.equal(registry.forExtension(profile.extension), null)
    assert.equal(v2Registry.forExtension(profile.extension), null)
    assert.equal(v2Registry.authorize(profile.id, 'preserve').allowed, true)
    assert.equal(v2Registry.authorize(profile.id, 'probe').allowed, false)
    assert.throws(() => profile.identify(new Uint8Array(new SharedArrayBuffer(32768))))
  }
  assert.equal(v2Registry.forExtension('.nes'), null)
})

test('DMG, CGB and dual headers match the chosen console and retain the model in the identity', () => {
  assert.throws(() => gbc.validate(handheld()), /Game Boy/)
  assert.throws(() => gb.validate(handheld({model:'cgb'})), /Game Boy Color/)
  const rom = handheld({model:'dual'})
  const [a,b] = profiles.map(({id}) => local.prepareBoundary({system:id, rom}))
  assert.equal(a.game.digest, checksum(rom))
  assert.equal(a.game.digest, b.game.digest)
  assert.notEqual(gameKey(a.game), gameKey(b.game))
  assert.throws(() => checkGame(a.game, b.game))
  assert.throws(() => checkBoundary(a.identity, b.identity))
  assert.throws(() => local.verifyBoundary(b.identity, {rom:handheld()}))
  rom[0x134] ^= 1
  assert.throws(() => gb.validate(rom), /checksum/)
  rom[0x134] ^= 1
  rom.writeUInt32BE(64, rom.length - 16)
  rom.writeUInt32BE(1, rom.length - 12)
  rom.write('GBX!', rom.length - 4)
  assert.throws(() => gbc.validate(rom), /GBX/)
})

test('ROM and RAM bank counts fit the declared controller', () => {
  for (const [type,ramSize,controller,banks,rtc] of [
    [0,0,'none',0,false], [3,3,'mbc1',4,false], [0x0f,0,'mbc3',0,true],
    [0x10,3,'mbc3',4,true], [0x13,5,'mbc3',8,false], [0x1b,4,'mbc5',16,false], [0x1e,5,'mbc5',8,false]
  ]) {
    const cart = inspectGbCartridge(handheld({type,ramSize}), 'gb')
    assert.deepEqual([cart.controller,cart.ramBytes,cart.rtc],[controller,banks * 8192,rtc])
  }
  for (const [type,ramSize,romSize = 0] of [
    [0xff,0], [0,2], [0,0,1], [3,0], [3,1], [3,4], [0x0f,3], [0x10,4],
    [0x1b,6], [0x1e,4], [3,2,7], [0x13,3,8]
  ]) assert.throws(() => gb.validate(handheld({type,ramSize,romSize})), /controller|bank count/)
  const bytes = handheld({type:3,ramSize:2,romSize:1})
  for (const count of [32768,65535]) assert.throws(() => gb.validate(bytes.subarray(0,count)), /bank count/)
})

for (const profile of profiles) test(profile.name + ' checks plain and ZIP paths through exactly 8 MiB', async t => {
  const {root} = storageFixture(t)
  const path = join(root, 'Cart' + profile.extension.toUpperCase()), zip = join(root, 'Cart.zip')
  const options = {registry:local, system:profile.id}
  const other = profile === gb ? gbc : gb
  const rom = handheld({model:profile.model,type:0x1b,ramSize:4,romSize:8})
  const extract = () => withSource(zip, source => readZipGame(source, 0, options))
  fs.writeFileSync(path,rom)
  const expected = profile.identify(rom)
  assert.deepEqual(profile.probe(path).identity,expected)
  assert.throws(() => other.probe(path))
  await assert.rejects(inspectSource(path, {...options,system:other.id}),{code:'EUNSUPPORTED'})
  const selected = await inspectSource(path, options)
  assert.deepEqual((await confirmSource(selected)).game,expected)
  fs.writeFileSync(zip,archive([{name:'game' + profile.extension, data:rom, method:8}]).bytes)
  assert.deepEqual((await extract()).game,expected)
  fs.appendFileSync(path,Buffer.alloc(1))
  assert.throws(() => profile.probe(path), /regular/)
  await assert.rejects(inspectSource(path,options))
  for (const data of [Buffer.concat([rom,Buffer.alloc(1)]),handheld({model:other.model})]) {
    fs.writeFileSync(zip,archive([{name:'game' + profile.extension,data}]).bytes)
    await assert.rejects(extract())
  }
})
