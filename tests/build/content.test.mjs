import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import fs from 'node:fs'
import {dirname, join} from 'node:path'
import {test} from 'node:test'
import {deflateRawSync} from 'node:zlib'
import {inspectFile, inspectSource, inspectTree, verifyReplacement} from '../../scripts/inspect-content.mjs'
import {layoutAt, recordedStep, sourcePath} from '../../scripts/verify-layout.mjs'
import {fingerprintId} from '../../src/contracts/records.mjs'
import {testRom} from '../../src/diagnostics/test-rom.mjs'
import {candidateBuild, expectedBuild, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const generator = 'src/diagnostics/test-rom.mjs'
const generators = [generator, 'tests/data/import-replay.test.mjs', 'tools/checks/audio-fixture.mjs', 'tests/fixtures/arm.mjs',
  'tests/fixtures/handhelds.mjs', 'tests/fixtures/gb-clock.mjs',
  'tests/fixtures/cartridges.mjs', 'tests/fixtures/keypad.mjs', 'tests/runtime/sound.test.mjs',
  'tests/systems/clock.test.mjs', 'tests/ui/controls.test.mjs']
const source = file => fs.readFileSync(join(import.meta.dirname, '../..', file))
const game = testRom()
const literal = (bytes, encoding = 'base64') => Buffer.from("const data = '" + bytes.toString(encoding) + "'")
const prefix = Buffer.from('some other content\n')

for (const scope of ['source', 'native', 'archive']) {
  const inspect = bytes => inspectFile(scope, 'deep/ordinary.mjs', bytes)
  test(scope + ' rejects raw and appended cartridge bytes', () => {
    assert.throws(() => inspect(game), /GBA game/)
    const homebrew = Buffer.from(game)
    homebrew[0xb2] = 0
    assert.throws(() => inspect(Buffer.concat([prefix, homebrew])), /GBA game/)
    const handheld = Buffer.alloc(32768)
    handheld[0x101] = 0xc3
    handheld[0x14d] = (-25 & 255)
    assert.throws(() => inspect(Buffer.concat([prefix, handheld])), /GB game/)
  })

  test(scope + ' rejects encoded games even after unrelated source', () => {
    for (const encoding of ['base64', 'base64url', 'hex'])
      assert.throws(() => inspect(Buffer.concat([prefix, literal(game, encoding)])), /GBA game/)
    assert.throws(() => inspect(Buffer.from('payloadlength ' + game.toString('base64'))), /GBA game/)
    assert.throws(() => inspect(Buffer.from('[' + game.subarray(0,192).join(',') + ']')), /GBA game/)
    const pieces = game.toString('base64').match(/.{1,64}/g)
    for (const start of ['payloadlength ', 'SomeDescription\n', '// '])
      for (const newline of ['\n', '\n// '])
        assert.throws(() => inspect(Buffer.from(start + pieces.join(newline))), /GBA game/)
    for (const separator of ['\n', "' +\n  '"])
      assert.throws(() => inspect(Buffer.from(pieces.join(separator))), /GBA game/)
    assert.throws(() => inspect(Buffer.from('//' + game.toString('base64'))), /GBA game/)
    assert.throws(() => inspect(literal(deflateRawSync(game))), /GBA game/)
  })

  test(scope + ' holds unknown raw and encoded BIOS images for review', () => {
    for (const size of [256, 1008, 2048, 2304, 16384]) {
      const image = Buffer.alloc(size, 0xa5)
      assert.throws(() => inspect(image), /BIOS-sized/)
      assert.throws(() => inspect(literal(image)), /BIOS-sized/)
      assert.throws(() => inspect(literal(image, 'hex')), /BIOS-sized/)
      const wrapped = image.toString('base64').match(/.{1,80}/g).join('\n')
      assert.throws(() => inspect(Buffer.from(wrapped)), /BIOS-sized/)
      assert.throws(() => inspect(Buffer.from('payloadlength ' + wrapped + '\nEND')), /BIOS-sized/)
    }
  })

  test(scope + ' rejects game names, starter code and disguised archives', () => {
    for (const file of ['a.GBA', 'game.gb', 'game.GbC', 'a.rom', 'nested.zip'])
      assert.throws(() => inspectFile(scope, file, prefix), /Game, firmware or packed archive/)
    assert.throws(() => inspectFile(scope, 'starters/bundle.mjs', prefix), /starter code/)
    for (const marker of ['#define ' + 'REG_DISPCNT 1', 'function ' + 'starterForGame() {}']) {
      const code = Buffer.from('/*' + ' '.repeat(100) + '*/\n' + marker)
      for (const payload of [code, literal(code), literal(Buffer.from(marker))])
        assert.throws(() => inspect(Buffer.concat([prefix, payload])), /starter code/)
    }
    const archive = Buffer.concat([Buffer.from('PK\x03\x04'), deflateRawSync(game)])
    assert.throws(() => inspect(Buffer.concat([prefix, archive])), /Embedded archive/)
    assert.throws(() => inspect(literal(archive)), /Embedded archive/)
    assert.doesNotThrow(() => inspect(Buffer.from('Riverbend\nNight Circuit\n' + 'a'.repeat(64))))
  })
}

test('byte literals and an unreviewed generator cannot bypass the path checks', () => {
  const bytes = game.subarray(0, 192).toString('hex').match(/../g)
  for (const run of ['0x' + bytes.join(', 0x'), '\\x' + bytes.join('\\x')])
    assert.throws(() => inspectFile('source', 'extra.mjs', Buffer.from(run)), /GBA game/)
  const code = Buffer.from('rom.' + 'writeUInt32LE(word, offset)')
  assert.throws(() => inspectFile('source', 'extra.mjs', code), /Unreviewed ROM generator/)
})

test('a native binary with coincidental marker bytes is not a cartridge', () => {
  const binary = Buffer.alloc(8192, 0x41)
  binary[0] = 0
  binary[100 + 3] = 0xea
  binary[100 + 0xb2] = 0x96
  inspectFile('native', '.native/probe', binary)
  assert.throws(() => inspectFile('native', '.native/probe', Buffer.concat([binary, game])), /GBA game/)
})

test('arm64 segment padding and truncated jump lookalikes still allow detection of appended games', () => {
  const inspect = bytes => inspectFile('native', '.native/probe', bytes)
  const binary = Buffer.alloc(8192)
  binary.writeUInt32LE(0xfeedfacf)
  binary.writeUInt32LE(0x0100000c, 4)
  binary[103] = 0xea
  inspect(binary)
  binary[4096] = 1
  inspect(binary)
  binary.writeUInt32LE(0xea410020, 100)
  inspect(binary)
  const blank = Buffer.from(game)
  blank.fill(0, 4, 192)
  assert.throws(() => inspect(Buffer.concat([binary, blank])), /GBA game/)

  binary[0x100] = 0x2d
  binary[0x101] = 0xc3
  binary[0x135] = 65
  binary[0x14d] = -25 - 65
  binary[0x14e] = 1
  inspect(binary)
  assert.throws(() => inspect(Buffer.concat([binary, Buffer.alloc(32768)])), /GB game/)
  binary[0x100] = 0xf3
  assert.throws(() => inspect(binary), /GB game/)
})

test('reviewed generators match at their exact source and archive paths only', () => {
  for (const file of generators) {
    const bytes = source(file)
    for (const scope of ['source', 'archive']) {
      inspectFile(scope, file, bytes)
      assert.throws(() => inspectFile(scope, file, Buffer.concat([bytes, prefix])), /Changed ROM generator/)
      assert.throws(() => inspectFile(scope, 'other/' + file, bytes), /Unreviewed ROM generator/)
    }
  }
})

test('inspectSource checks tracked paths and working bytes, including missing generators and links', t => {
  const {root, dir, env} = storageFixture(t)
  const git = (...args) => execFileSync('git', args, {cwd:dir, env:{...env,
    GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'}})
  git('init', '-q')
  for (const file of generators) {
    fs.mkdirSync(dirname(join(dir, file)), {recursive:true})
    fs.writeFileSync(join(dir, file), source(file))
  }
  const extra = join(dir, 'other source.mjs')
  fs.writeFileSync(extra, game)
  git('add', '--', ...generators.slice(1))
  assert.throws(() => inspectSource(dir), /Missing reviewed ROM generator/)
  git('add', '--', generator)
  assert.equal(inspectSource(dir), generators.length)
  const link = join(root, 'linked')
  fs.symlinkSync(dir, link)
  assert.throws(() => inspectSource(link), /Unexpected source link/)
  fs.writeFileSync(extra, prefix)
  git('add', '--', 'other source.mjs')
  assert.equal(inspectSource(dir), generators.length + 1)
  for (const payload of [game, literal(game)]) {
    fs.writeFileSync(extra, payload)
    assert.throws(() => inspectSource(dir), /GBA game/)
  }
  fs.unlinkSync(extra)
  fs.symlinkSync(generator, extra)
  assert.throws(() => inspectSource(dir), /Unexpected source link/)
  fs.unlinkSync(extra)
  fs.writeFileSync(extra, prefix)
  fs.renameSync(join(dir, 'src'), join(root, 'src'))
  fs.symlinkSync('../src', join(dir, 'src'))
  assert.throws(() => inspectSource(dir), /Unexpected source link/)
  fs.unlinkSync(join(dir, 'src'))
  fs.renameSync(join(root, 'src'), join(dir, 'src'))
  fs.mkdirSync(join(dir, 'saves'))
  fs.writeFileSync(join(dir, 'saves/private.mjs'), prefix)
  git('add', '--', 'saves/private.mjs')
  assert.throws(() => inspectSource(dir), /Unexpected source path/)
})

test('raw and encoded payloads are caught inside generators before digest rejection', () => {
  for (const payload of [game, literal(game)]) {
    const bytes = Buffer.concat([source(generator), payload])
    assert.throws(() => inspectFile('source', generator, bytes), /Embedded GBA game/)
  }
})

test('the reviewed open replacement is bound to both revision and full image digest', () => {
  const digest = 'ea370175428d57d0bb77cd6b8e3b3c56a63849ff2122de9e5c2ddf256c2d3836'
  for (const build of [expectedBuild, candidateBuild]) {
    verifyReplacement(build.revision, digest)
    assert.throws(() => verifyReplacement(build.revision, digest.slice(0, -1) + '0'), /replacement/)
    assert.throws(() => verifyReplacement('0'.repeat(40), digest), /replacement/)
  }
  const image = Buffer.alloc(16384)
  for (let i = 3; i < 28; i += 4) image[i] = 0xea
  const wrapped = Buffer.concat([prefix, image])
  assert.throws(() => inspectFile('source', 'extra.mjs', wrapped), /Embedded firmware/)
  for (const scope of ['native', 'archive']) {
    assert.throws(() => inspectFile(scope, '.native/bridge.dylib', wrapped), /replacement/)
    assert.throws(() => inspectFile(scope, '.native/bridge.dylib', prefix), /Missing reviewed BIOS/)
    assert.throws(() => inspectFile(scope, '.native/bridge.dylib', image), /BIOS-sized/)
    assert.throws(() => inspectFile(scope, 'external', wrapped), /Embedded firmware/)
  }
})

// Run after tests/build/build.test.mjs or stage both ABIs with
// npm run core and sh build-core.sh --legacy before running standalone.
for (const [dir, build] of [['.native', candidateBuild], ['.native/legacy', expectedBuild]]) {
  const bridge = dir + '/bridge.dylib'
  const archive = dir + '/core-' + fingerprintId(build) + '/mgba_libretro.a'
  test('ABI ' + build.abi + ' accepts the compiled core only at reviewed paths and still scans it', () => {
    for (const file of [bridge, archive]) {
      const bytes = source(file)
      for (const scope of ['native', 'archive']) {
        inspectFile(scope, file, bytes)
        assert.throws(() => inspectFile(scope, 'other/' + file, bytes), /firmware|archive/)
        for (const payload of [game, literal(game)])
          assert.throws(() => inspectFile(scope, file, Buffer.concat([bytes, payload])), /GBA game/)
        assert.throws(() => inspectFile(scope, file, Buffer.concat([bytes, literal(Buffer.alloc(16384))])),
          /BIOS-sized/)
        assert.throws(() => inspectFile(scope, file, Buffer.concat([bytes, Buffer.alloc(16384,0xa5)])),
          /archive member|native image/)
      }
    }
  })

  test('ABI ' + build.abi + ' rejects a changed bridge image and a damaged replacement member', () => {
    const bytes = source(bridge)
    const start = bytes.indexOf(Buffer.from('d30000eae10000ea', 'hex'))
    assert.ok(start >= 0)
    bytes[start + 16383] ^= 1
    assert.throws(() => inspectFile('native', bridge, bytes), /Unreviewed mGBA BIOS replacement/)

    const library = source(archive)
    for (const opcode of [0xc3, 0, 0xf3, 0x2d]) {
      const handheld = Buffer.alloc(32768)
      handheld[0x100] = opcode
      if (opcode !== 0xc3) handheld[0x101] = 0xc3
      handheld[0x14d] = -25 & 255
      assert.throws(() => inspectFile('native', archive, Buffer.concat([library, handheld])), /GB game/)
    }
    const name = library.indexOf('hle-bios.c.o')
    assert.ok(name > 0)
    const corruptName = Buffer.from(library)
    corruptName[name + 1] = 0
    assert.throws(() => inspectFile('native', archive, corruptName), /archive member/)
    assert.throws(() => inspectFile('native', archive, library.subarray(0, name)), /archive member/)
    // LLVM can pack the initializer at any bit alignment. Match the
    // bridge vectors inside this member, ignoring the first partial byte.
    const member = library.subarray(name, name + Number(library.toString('ascii', name - 12, name - 2)))
    const vectors = bytes.subarray(start, start + 12)
    let offset = -1
    for (let shift = 0; shift < 8 && offset < 0; shift++) {
      const packed = vectors.map((byte, i) => (byte << shift) | (vectors[i - 1] >>> (8 - shift)))
      offset = member.indexOf(packed.subarray(1))
    }
    assert.ok(offset > 0)
    member[offset + 4] ^= 1
    assert.throws(() => inspectFile('native', archive, library), /Unreviewed mGBA BIOS replacement/)
    member[offset + 4] ^= 1
    library[name] ^= 1
    assert.throws(() => inspectFile('archive', archive, library), /BIOS replacement/)
  })
}

test('retired GB artifacts have no place in a native build or release archive', () => {
  const cache = '.native/core-' + fingerprintId(gbBuild)
  for (const file of ['.native/gb-bridge.dylib', cache + '/mgba_libretro.a', cache + '/receipt.json'])
    for (const scope of ['native', 'archive'])
      assert.throws(() => inspectFile(scope, file, prefix), /Retired GB/)
})

for (const [name, step, prior, extra = []] of [
  ['preflight',250,240], ['build',251,250],
  ['gba',259,258,['scripts/windows/gba.mjs','tests/systems/windows-gba.test.mjs']],
  ['nes',261,260,['scripts/windows/nes.mjs','tests/systems/windows-nes.test.mjs']]
]) {
  test('only the Windows ' + name + ' enters the source layout at step ' + step, () => {
    const file = 'scripts/windows/' + name + '.ps1'
    const bytes = source(file)
    assert.deepEqual(layoutAt(step).added, [...layoutAt(prior).added, file, ...extra])
    assert.ok(sourcePath(file))
    assert.ok(!sourcePath('scripts/windows/other.ps1'))
    for (const scope of ['source','archive']) {
      inspectFile(scope, file, bytes)
      assert.throws(() => inspectFile(scope, 'other/' + file, bytes), /PowerShell/)
    }
    assert.throws(() => inspectFile('native', file, bytes), /PowerShell/)
  })
}

test('the private NES profile first enters the source layout at step 240', () => {
  const file = 'src/systems/nes.mjs'
  assert.ok(!layoutAt(238).added.includes(file))
  assert.ok(layoutAt(240).added.includes(file))
  inspectFile('source', file, source(file))
})

test('the local callback fixture first enters the source layout at step 238', () => {
  const file = 'tests/native/libretro-test.c'
  assert.ok(!layoutAt(237).added.includes(file))
  assert.ok(layoutAt(238).added.includes(file))
  inspectFile('source', file, source(file))
})

test('the writable home helper enters the source layout after step 229', () => {
  const file = 'src/data/upgrade/copy-home.mjs'
  assert.ok(!layoutAt(229).added.includes(file))
  assert.ok(layoutAt(recordedStep).added.includes(file))
  inspectFile('source',file,source(file))
})

test('only the pinned gamepad source and helper belong at their exact paths', () => {
  const swift = 'native/gamepad/main.swift', helper = '.native/gamepad'
  const bytes = source(swift), image = source(helper)
  assert.ok(sourcePath(swift))
  assert.ok(!sourcePath('native/gamepad/other.swift'))
  assert.ok(!layoutAt(145).added.includes(swift))
  assert.ok(layoutAt(recordedStep).added.includes(swift))
  for (const scope of ['source','archive']) {
    inspectFile(scope, swift, bytes)
    assert.throws(() => inspectFile(scope, swift, Buffer.concat([bytes,prefix])), /source or flags/)
    assert.throws(() => inspectFile(scope, 'other/' + swift, bytes), /Swift source/)
  }
  for (const scope of ['native','archive']) {
    inspectFile(scope, helper, image)
    assert.throws(() => inspectFile(scope, 'other/' + helper, image), /gamepad helper/)
    assert.throws(() => inspectFile(scope, helper, source('.native/tty-probe')), /gamepad helper/)
    assert.throws(() => inspectFile(scope, helper, Buffer.concat([image,prefix])), /gamepad helper/)
  }
})

test('only the native build accepts the two exact launcher links', t => {
  const {root} = storageFixture(t)
  const native = join(root, '.native')
  const bin = join(native, 'bin')
  fs.mkdirSync(bin, {recursive:true})
  fs.writeFileSync(join(root, 'terminal.mjs'), prefix)
  fs.writeFileSync(join(native, 'bridge.dylib'), source('.native/bridge.dylib'))
  assert.throws(() => inspectTree(native, 'native'), /Incomplete/)
  fs.writeFileSync(join(native, 'audio.dylib'), source('.native/audio.dylib'))
  assert.throws(() => inspectTree(native, 'native'), /Incomplete/)
  fs.writeFileSync(join(native, 'gamepad'), source('.native/gamepad'))
  assert.equal(inspectTree(root, 'archive'), 4)
  for (const name of ['tames', 'termgba']) {
    const link = join(bin, name)
    fs.symlinkSync('../../terminal.mjs', link)
    assert.equal(inspectTree(native, 'native'), 3)
    assert.throws(() => inspectTree(root, 'archive'), /Unexpected link/)
    fs.unlinkSync(link)
    fs.symlinkSync('../../other.mjs', link)
    assert.throws(() => inspectTree(native, 'native'), /Unexpected link/)
    fs.unlinkSync(link)
  }
  fs.symlinkSync('../../terminal.mjs', join(bin, 'other'))
  assert.throws(() => inspectTree(native, 'native'), /Unexpected link/)
})

test('native helpers reject trailing bytes and loose LLVM objects outside the core', () => {
  const helper = source('.native/tty-probe')
  for (const scope of ['native','archive']) {
    const check = data => inspectFile(scope, '.native/tty-probe', data)
    check(helper)
    assert.throws(() => check(Buffer.concat([helper,Buffer.alloc(256)])), /native image/)
    const image = Buffer.concat([helper,Buffer.alloc(256)])
    for (let p = 32; p < 32 + image.readUInt32LE(20); p += image.readUInt32LE(p + 4)) {
      if (image.readUInt32LE(p) !== 0x1d) continue
      image.writeUInt32LE(image.readUInt32LE(p + 12) + 256,p + 12)
      break
    }
    assert.throws(() => check(image), /native image padding/)
    assert.throws(() => check(Buffer.from('BC\xc0\xde', 'latin1')), /archive/)
  }
})

test('walk every unpacked member and native subdirectory without following links', t => {
  const {dir} = storageFixture(t)
  const nested = join(dir, 'a', 'b')
  fs.mkdirSync(nested, {recursive:true})
  const file = join(nested, 'readme')
  fs.writeFileSync(file, prefix)
  assert.equal(inspectTree(dir, 'archive'), 1)
  assert.throws(() => inspectTree(dir, 'native'), /Incomplete/)
  for (const scope of ['native', 'archive']) {
    for (const bytes of [game, literal(game), Buffer.alloc(16384), literal(Buffer.alloc(16384))]) {
      fs.writeFileSync(file, bytes)
      assert.throws(() => inspectTree(dir, scope), /GBA game|BIOS-sized/)
    }
  }
  fs.unlinkSync(file)
  fs.symlinkSync('..', file)
  for (const scope of ['native', 'archive']) assert.throws(() => inspectTree(dir, scope), /Unexpected link/)
})

test('only the four reviewed Actions workflows enter the source layout at step 265', () => {
  const paths = ['ci','nightly','release','publish'].map(name => '.github/workflows/' + name + '.yml')
  assert.deepEqual(layoutAt(265).added, [...layoutAt(264).added,...paths,'scripts/windows/portable.mjs'])
  for (const path of paths) {
    assert.ok(sourcePath(path))
    inspectFile('source',path,source(path))
  }
  for (const path of ['ci.yml','.github/workflows/other.yml','.github/workflows/ci.yaml',
    '.github/workflows/../ci.yml','.github/workflows/CI.yml']) assert.ok(!sourcePath(path))
})
