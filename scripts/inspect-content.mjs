// Run after the native build in the clean release clone. Pass each unpacked
// release root as a separate argument. Never run or unpack a scanned file.
import {execFileSync} from 'node:child_process'
import {hash} from 'node:crypto'
import fs from 'node:fs'
import {join} from 'node:path'
import {inflateRawSync} from 'node:zlib'
import {checksum, fingerprintId} from '../src/contracts/records.mjs'
import {candidateBuild, expectedBuild, gbBuild, gbArchiveHash, gbBridgeHash} from '../src/systems/mgba/compat.mjs'
import {gamepadImage} from '../src/app/supervisor.mjs'
import {checkGamepadInput} from './inputs.mjs'
import {sourcePath} from './verify-layout.mjs'

// These files generate or assemble cartridge instructions. A test that only
// calls a generator does not acquire permission to embed its output.
const generators = new Map([
  ['tests/fixtures/handhelds.mjs', '4b996cef203c4a3bb720ad6c0b013fcefcfe967542410bf6b066df080f7b321b'],
  ['tests/fixtures/gb-clock.mjs', 'bd7bd6fef5751546c7de01731bae4c2498e0a1b0957e63f602bd4bf1d9fdca1b'],
  ['tests/data/import-replay.test.mjs', '14b013377b32d60b26441b09e4bc25131d910b203a15d1dbcc305a70fd8307a6'],
  ['src/diagnostics/test-rom.mjs', '54d2ec09761010e6636624c37e97ed182221f50b73b51a9023d3c8b5a7ec16eb'],
  ['tools/checks/audio-fixture.mjs', '1cd97903d93a44a63d36b2002e4b3d45689c328246fbfde2f2048537525107d0'],
  ['tests/fixtures/arm.mjs', '21280f0da4ecb7b6809e0dd78db7044db2f33543df364f3a46ee5d43940d0ac2'],
  ['tests/fixtures/cartridges.mjs', '54575f9a0f463834b576ddb24a2060316d158acd6ff481782812b221cdf0b07c'],
  ['tests/fixtures/keypad.mjs', '9daaa1e4b64b8754907c2cfccb0fc29a5182556541680073ecb0142d9b60084e'],
  ['tests/runtime/sound.test.mjs', '0db505b76f00951834e5c1f9a814792776bf2853323325f9735d80cc03136c7f'],
  ['tests/systems/clock.test.mjs', '50d9b91e53d403b430b5a5887a7d710f71d4f0ea81accef32ab4438ccb745090'],
  ['tests/ui/controls.test.mjs', '0883ed208de6c8f35ce2acf268d29c2a74119dd2b65227013b4e146da6fc0cb7']
])

// Also catch renamed copies of the six retired files.
const starterCode = new Set([
  '8bcc1638e6ccb26a2ed82f2c84eae60dfa07a38dd6f3e49d2980c1aef9e135b0',
  '86a446586496e7b0c2c65509628ca8cae6dae9e56c61c5703c486f48372a6c6f',
  'f9d85b29a23e7cf5e50a6d2e7300557168e80ada479024e48c925cea8e23205e',
  '8a19f20ae98e727203085330b91dab547f5f06e86e748bb7122a5605f3776ab1',
  'efa478891fd5896e5c284022393b5603c59cd58da588854e99c0b9e13eba613a',
  '476d00d4eaf054167074cb737d9d76efe3080115a21ec6a6f9dbb836484df09f'
])

// SHA-1 identifiers from the pinned mGBA res/nointro.dat BIOS entries.
// A miss never grants permission to ship an unknown firmware-sized blob.
const firmware = new Set([
  '300c20df6731a33952ded8c436f7f186d25d3492', '3d4b5d095576f5b994bf62c00cac9428a88b2b78',
  'aa98a2ad32b86106340665d1222d7d973a1361c7', 'dca614d5ab7ab238043f8097c88944fa48381c71',
  '4ed31ec6b0b175bb109c0eb5fd3d193da823339f', '8bd501e31921e9601788316dbd3ce9833a97bcbc',
  '4e68f9da03c310e84c523654b9026e51f26ce7f0', '1776bd61b8db71fc4c4d4b5feab4a21b3c1fd95b',
  '1293d68bf9643bc4f36954c1e80e38f39864528d', 'df5a0d2d49de38fbd31cc2aab8e62c8550e655c0',
  'f5f33729a956131d9c44310f0ae3bb0599e9ec3e', 'd24f388ac71b1cbc9b1d258fd10be13f8cdd3328',
  'fa5287e24b0fa533b3b5ef2b28a81245346c1a0f', '0daac31acb6cb346fc954368acb02acb3adcc3ab',
  'd88c4f29a8d383b2becfe4123671c5ce1f5fdf7b', '915c141e6dd188b580befdd034705e5c747027cf',
  'dce8de70944e45b5687edef09370b6449f39a918'
])

// src/gba/hle-bios.c defines hleBios[GBA_SIZE_BIOS]. Hash the complete
// compiled image including C's zero fill after the 1164 explicit bytes.
export function verifyReplacement(revision, digest) {
  if (revision !== '0756cfb071bf1031b60777cfa02efa360a015c32' ||
      digest !== 'ea370175428d57d0bb77cd6b8e3b3c56a63849ff2122de9e5c2ddf256c2d3836')
    throw Error('Unreviewed mGBA BIOS replacement')
}

// The GB-only build contains no GBA BIOS replacement. Match both reviewed
// outputs exactly, independently of the mutable local cache receipt.
const gbImages = new Map([
  ['.native/gb-bridge.dylib', gbBridgeHash],
  ['.native/core-' + fingerprintId(gbBuild) + '/mgba_libretro.a', gbArchiveHash]
])
const cores = new Map()
for (const [dir, build] of [['.native', candidateBuild], ['.native/legacy', expectedBuild]]) {
  cores.set(dir + '/bridge.dylib', build)
  cores.set(dir + '/core-' + fingerprintId(build) + '/mgba_libretro.a', build)
}

function gbaHeader(bytes, start, machO) {
  // The player also accepts unfixed homebrew with a blank logo area.
  if (bytes.subarray(start + 4, start + 0xa0).every(x => !x)) {
    // An arm64 instruction can end in EA just before segment padding.
    // With an entirely blank header, check where the ARM branch lands.
    if (!machO || bytes.subarray(start + 0xa0, start + 192).some(Boolean)) return true
    const target = 8 + 4 * bytes.readIntLE(start, 3)
    return target >= 192 && start + target + 4 <= bytes.length && bytes.readUInt32LE(start + target) !== 0
  }
  if (bytes[start + 0xb2] !== 0x96) return false
  if (!start || !bytes.subarray(0, start).includes(0)) return true
  // Two incidental bytes are common inside machine code. Require the
  // reserved fields or a consistent complement checksum there as well.
  if (bytes.subarray(start + 0xb5, start + 0xbc).every(x => !x)) return true
  const sum = bytes.subarray(start + 0xa0, start + 0xbe).reduce((n, x) => n + x, 0x19)
  return !bytes[start + 0xb3] && !bytes[start + 0xb4] && !(sum & 255)
}

// Apple clang stores the replacement as LLVM bitcode when linking with
// LTO. Read its initializer through pipes only. Never link or run the input.
function checkBitcode(object, build) {
  if (object.length < 24 || object.length > 65536 || object.readUInt32LE() !== 0x0b17c0de ||
      object.readUInt32LE(8) !== 20 || object.readUInt32LE(20) !== 0xdec04342)
    throw Error('Invalid BIOS replacement object')
  const end = 20 + object.readUInt32LE(12)
  if (end > object.length || object.length - end > 15 || object.subarray(end).some(Boolean))
    throw Error('Invalid BIOS replacement length')
  let ir
  try {
    ir = execFileSync('/usr/bin/clang', ['-cc1', '-x', 'ir', '-emit-llvm', '-disable-llvm-passes', '-o', '-', '-'],
      {input:object, encoding:'utf8', timeout:5000, maxBuffer:65536, stdio:['pipe','pipe','ignore']})
  } catch { throw Error('Unreadable BIOS replacement') }
  const type = '<{ [1164 x i8], [15220 x i8] }>'
  const prefix = '@hleBios = local_unnamed_addr constant ' + type + ' <{ [1164 x i8] c"'
  const suffix = '", [15220 x i8] zeroinitializer }>, align 1'
  const definitions = ir.split('\n').filter(line => /^(?:@|define |module asm )/.test(line))
  const [line] = definitions
  if (definitions.length !== 1 || !line.startsWith(prefix) || !line.endsWith(suffix))
    throw Error('Unexpected BIOS replacement initializer')
  const data = line.slice(prefix.length, -suffix.length).replace(/\\(\\|[\dA-F]{2})/g,
    (_, escape) => escape === '\\' ? escape : String.fromCharCode(parseInt(escape, 16)))
  if (data.length !== 1164) throw Error('Invalid BIOS replacement size')
  const image = Buffer.alloc(16384)
  image.write(data, 'latin1')
  verifyReplacement(build.revision, checksum(image))
}

// Walk the BSD ar headers, including extended names. A symbol reference,
// a second member or a replacement appended outside its object is invalid.
function checkArchive(bytes, build, rawOffset) {
  if (bytes.toString('latin1', 0, 8) !== '!<arch>\n') throw Error('Wrong native core identity')
  let found = false
  for (let pos = 8; pos < bytes.length;) {
    const header = bytes.toString('latin1', pos, pos + 60)
    const extra = Number(header.slice(3, 16))
    const size = Number(header.slice(48, 58))
    const start = pos + 60 + extra, end = pos + 60 + size
    if (!/^#1\/\d+ *$/.test(header.slice(0, 16)) || !/^\d+ *$/.test(header.slice(48, 58)) ||
        header.slice(58) !== '\x60\n' || extra < 1 || start >= end || end > bytes.length)
      throw Error('Invalid native archive member')
    const name = bytes.toString('latin1', pos + 60, start).replace(/\0+$/, '')
    if (!name || name.includes('\0')) throw Error('Invalid native archive member name')
    const object = bytes.subarray(start, end)
    checkImageSize(object)
    if (name === 'hle-bios.c.o') {
      if (build === gbBuild) throw Error('Unexpected GB BIOS replacement')
      if (found) throw Error('Duplicate BIOS replacement')
      found = true
      if (rawOffset < 0) checkBitcode(object, build)
      else if (rawOffset < start || rawOffset + 16384 > end || object.readUInt32LE() !== 0xfeedfacf)
        throw Error('Misplaced BIOS replacement')
    } else if (object.includes('/src/gba/hle-bios.c')) throw Error('Unexpected BIOS replacement object')
    pos = end + (size % 2)
    if (pos > bytes.length) throw Error('Truncated native archive')
  }
  if (build !== gbBuild && !found) throw Error('Missing reviewed BIOS replacement')
}

function checkImageSize(bytes) {
  const biosSize = [256, 1008, 2048, 2304, 16384].includes(bytes.length)
  if ((biosSize || [32768, 131072, 524288].includes(bytes.length)) && firmware.has(hash('sha1', bytes)))
    throw Error('Known console firmware')
  if (biosSize) throw Error('Unreviewed BIOS-sized image')
}

function checkBytes(bytes, core, archive = false) {
  checkImageSize(bytes)
  const digest = checksum(bytes)
  const text = bytes.toString('latin1')
  if (starterCode.has(digest) ||
      /#define\s+REG_DISPCNT\b|function\s+(?:buildStarters|starterForGame)\s*\(/.test(text))
    throw Error('Bundled starter code')
  if (bytes.includes('PK\x03\x04') || bytes.includes('7z\xbc\xaf\x27\x1c', 'latin1') ||
      bytes.includes('Rar!\x1a\x07')) throw Error('Embedded archive')

  if (!archive && (bytes.includes('!<arch>\n') || bytes.includes('BC\xc0\xde', 'latin1')))
    throw Error('Unreviewed native archive or BIOS replacement')

  // Search at every offset, including inside native code and after text.
  // A real ARM interrupt table takes precedence over the cartridge probe.
  const machO = bytes.length >= 8 && bytes.readUInt32LE() === 0xfeedfacf && bytes.readUInt32LE(4) === 0x0100000c
  let rawOffset = -1
  for (let p = bytes.indexOf(0xea, 3); p >= 0 && p - 3 + 192 <= bytes.length; p = bytes.indexOf(0xea, p + 1)) {
    const start = p - 3
    if (!bytes[p - 1] && !bytes[p + 3] && bytes[p + 4] === 0xea &&
        !bytes[p + 7] && bytes[p + 8] === 0xea) {
      if (!core || rawOffset >= 0) throw Error('Embedded firmware')
      verifyReplacement(core.revision, checksum(bytes.subarray(start, start + 16384)))
      rawOffset = start
      p = start + 16383
      continue
    }
    if (gbaHeader(bytes, start, machO)) throw Error('Embedded GBA game')
  }
  if (core && !archive && rawOffset < 0) throw Error('Missing reviewed BIOS replacement')

  // GB and GBC jump entry plus header checksum, without storing a logo.
  for (let p = bytes.indexOf(0xc3, 0x100); p >= 0; p = bytes.indexOf(0xc3, p + 1)) {
    for (const entry of [p, p - 1]) {
      if (entry < 0x100 || entry + 0x50 > bytes.length || bytes[entry + 0x48] > 8 ||
          bytes[entry + 0x49] > 5 || bytes[entry + 0x4a] > 1 ||
          !bytes.subarray(entry + 0x34, entry + 0x3f).every(x => x === 0 || (x >= 32 && x <= 126))) continue
      // Native code can look like a jump after an arbitrary byte. Check
      // title padding for atypical prefixes in bitcode or when a Mach-O
      // cannot even fit the declared banks. Keep direct JP, NOP and DI.
      const size = 32768 << bytes[entry + 0x48]
      if ((archive || (machO && entry - 0x100 + size > bytes.length)) &&
          entry !== p && ![0, 0xf3].includes(bytes[entry]) &&
          /\0[^\0]/.test(bytes.toString('latin1', entry + 0x34, entry + 0x3f))) continue
      const sum = bytes.subarray(entry + 0x34, entry + 0x4d).reduce((n, x) => n - x - 1, 0)
      if ((sum & 255) === bytes[entry + 0x4d]) throw Error('Embedded GB game')
    }
  }
  return {rawOffset, digest, text}
}

function checkToken(token) {
  if (/^[\da-f]+$/i.test(token)) checkBytes(Buffer.from(token, 'hex'))
  const decoded = Buffer.from(token, 'base64')
  checkBytes(decoded)
  if (token.length < 128) return
  // The retired bundle used raw DEFLATE inside base64.
  let unpacked
  try { unpacked = inflateRawSync(decoded, {maxOutputLength: 32 << 20}) }
  catch (error) {
    if (!['Z_DATA_ERROR', 'Z_BUF_ERROR'].includes(error.code)) throw error
  }
  if (unpacked) checkBytes(unpacked)
}

// A nearby word can shift the base64 alignment or change the decoded
// length. Check each fixed-width group, with and without its last fragment.
function checkLines(text) {
  const lines = text.replace(/^[ \t]*\/\/[ \t]*/gm, '').split(/\s+/)
  for (let i = 0; i < lines.length;) {
    const start = i++, width = lines[start].length
    if (width < 8 || !/^[A-Za-z0-9+/_-]+$/.test(lines[start])) continue
    while (lines[i]?.length === width && /^[A-Za-z0-9+/_-]+$/.test(lines[i])) i++
    if ((i - start) * width < 64) continue
    const body = lines.slice(start,i).join('')
    if (i > start + 1) checkToken(body)
    if (lines[i]?.length <= width && /^[A-Za-z0-9+/_-]+={0,2}$/.test(lines[i]))
      checkToken(body + lines[i])
  }
}

function checkEncoded(text) {
  // The last line of a wrapped literal can be just two symbols and padding.
  const joined = text.replace(/['"]\s*\+\s*['"]/g, '')
  if (joined.includes('\n')) checkLines(joined)
  for (const [run] of joined.matchAll(/(?:[A-Za-z0-9+/_-]{8,}\s+)*[A-Za-z0-9+/_-]{2,}={0,2}/g)) {
    if (run.length < 24) continue
    const token = run.replace(/\s/g, '')
    // A preceding word can be legal base64 and shift every following byte.
    if (run.length !== token.length) {
      for (const part of run.split(/\s+/)) if (part.length >= 24) checkToken(part)
    }
    checkToken(token)
    if (token.startsWith('//')) checkToken(token.slice(2))
  }
  for (const [run] of text.matchAll(/(?<!\d)(?:\d{1,3}\s*,\s*){191,}\d{1,3}(?!\d)/g)) {
    const values = run.split(',').map(Number)
    if (values.every(n => n <= 255)) checkBytes(Buffer.from(values))
  }
  for (const [run] of text.matchAll(/(?:(?:0x|\\x)[\da-f]{2}[\s,]*){192,}/gi))
    checkBytes(Buffer.from(run.replace(/0x|\\x|[\s,]/gi, ''), 'hex'))
}

// On the supported Mac toolchain the code signature ends each linked
// executable or dylib. Reject trailing data even if it has no known header.
function checkLinkedImage(bytes) {
  if (bytes.length < 32 || bytes.readUInt32LE() !== 0xfeedfacf ||
      ![2,6].includes(bytes.readUInt32LE(12))) return
  const commands = bytes.readUInt32LE(16), end = 32 + bytes.readUInt32LE(20)
  let offset = 32, signedEnd
  for (let i = 0; i < commands; i++) {
    if (end > bytes.length || offset + 8 > end) throw Error('Invalid native image')
    const size = bytes.readUInt32LE(offset + 4)
    if (size < 8 || offset + size > end) throw Error('Invalid native image command')
    if (bytes.readUInt32LE(offset) === 0x1d) { // LC_CODE_SIGNATURE
      if (size !== 16 || signedEnd !== undefined) throw Error('Invalid native image signature')
      const start = bytes.readUInt32LE(offset + 8)
      signedEnd = start + bytes.readUInt32LE(offset + 12)
      if (start < end || start + 12 > bytes.length || bytes.readUInt32BE(start) !== 0xfade0cc0)
        throw Error('Invalid native image signature')
      const used = start + bytes.readUInt32BE(start + 4)
      if (used < start + 12 || used > signedEnd || signedEnd - used >= 16 || bytes.subarray(used).some(Boolean))
        throw Error('Unexpected native image padding')
    }
    offset += size
  }
  if (offset !== end || signedEnd !== bytes.length) throw Error('Unexpected native image extent')
}

export function inspectFile(scope, file, bytes) {
  if (/(^|\/)starters\//i.test(file)) throw Error('Bundled starter code')
  if (/\.(?:gba?|agb|gbc|sgb|gbx|rom|bin|bios|zip|7z|rar|tgz|tar|gz|bz2|xz)$/i.test(file))
    throw Error('Game, firmware or packed archive')
  const build = scope === 'source' ? undefined : cores.get(file)
  const gb = scope !== 'source' && gbImages.get(file)
  if (gb && checksum(bytes) !== gb) throw Error('Unreviewed GB core image')
  const archive = (gb || build) && file.endsWith('.a')
  const {rawOffset, digest, text} = checkBytes(bytes, build, archive)
  if (file.endsWith('.swift')) {
    if (scope === 'native' || file !== 'native/gamepad/main.swift') throw Error('Unexpected Swift source')
    checkGamepadInput(bytes)
  }
  if (digest === gamepadImage || file === '.native/gamepad') {
    if (scope === 'source' || file !== '.native/gamepad' || digest !== gamepadImage)
      throw Error('Unreviewed gamepad helper')
  }
  checkEncoded(text)
  checkLinkedImage(bytes)
  if (archive) checkArchive(bytes, gb ? gbBuild : build, rawOffset)
  else if ((gb || build) && (bytes.readUInt32LE() !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x0100000c ||
      bytes.readUInt32LE(12) !== 6 || !text.includes(JSON.stringify(gb ? gbBuild : build))))
    throw Error('Wrong native core identity')
  if (generators.has(file)) {
    if (generators.get(file) !== digest) throw Error('Changed ROM generator')
  } else if ([...generators.values()].includes(digest) ||
      /\bassembleRom\s*\(|\brom\s*\.\s*writeUInt32LE\s*\(|\b0xea00[0-9a-f]{4}\b|armv4t[-]none-eabi/i.test(text)) {
    throw Error('Unreviewed ROM generator')
  }
}

export function inspectSource(root) {
  if (!fs.lstatSync(root).isDirectory()) throw Error('Unexpected source link or special file')
  const files = execFileSync('git', ['ls-files', '-z'], {cwd:root, encoding:'utf8',
    stdio:['ignore','pipe','ignore'], env:{PATH:process.env.PATH, GIT_NO_LAZY_FETCH:'1',
      GIT_ALLOW_PROTOCOL:'file', GIT_CONFIG_GLOBAL:'/dev/null', GIT_CONFIG_NOSYSTEM:'1'}}).split('\0').filter(Boolean)
  for (const file of files) {
    if (!sourcePath(file)) throw Error('Unexpected source path')
    let path = root
    for (const part of file.split('/')) {
      path = join(path, part)
      if (fs.lstatSync(path).isSymbolicLink()) throw Error('Unexpected source link')
    }
    if (!fs.lstatSync(path).isFile()) throw Error('Unexpected special file')
    inspectFile('source', file, fs.readFileSync(path))
  }
  for (const file of generators.keys()) if (!files.includes(file)) throw Error('Missing reviewed ROM generator')
  return files.length
}

export function inspectTree(root, scope) {
  let count = 0, bridge = false, audio = false, gb = false, gamepad = false
  function walk(path, file) {
    const stat = fs.lstatSync(path)
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(path)) walk(join(path, name), join(file, name))
      return
    }
    if (scope === 'native' && stat.isSymbolicLink() && /^\.native\/bin\/(?:tames|termgba)$/.test(file) &&
        fs.readlinkSync(path) === '../../terminal.mjs') return
    if (!stat.isFile() || !file) throw Error('Unexpected link or special file')
    inspectFile(scope, file, fs.readFileSync(path))
    if (file === '.native/bridge.dylib') bridge = true
    if (file === '.native/audio.dylib') audio = true
    if (file === '.native/gb-bridge.dylib') gb = true
    if (file === '.native/gamepad') gamepad = true
    count++
  }
  walk(root, scope === 'native' ? '.native' : '')
  if (!count || (scope === 'native' && (!bridge || !audio || !gb || !gamepad)))
    throw Error('Incomplete content inventory')
  return count
}

if (import.meta.main) {
  const root = join(import.meta.dirname, '..')
  let stage = 'source'
  try {
    console.log(inspectSource(root), 'tracked files checked')
    stage = 'native'
    console.log(inspectTree(join(root, '.native'), stage), 'native files checked')
    stage = 'archive'
    for (const dir of process.argv.slice(2)) console.log(inspectTree(dir, stage), 'archive files checked')
  } catch (error) {
    console.error('Content check failed in ' + stage + ' (' + (error.code || error.message) + ')')
    process.exitCode = 1
  }
}
