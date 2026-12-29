import {gbaBindings} from '../contracts/bindings.mjs'
import {checksum, expect, fingerprintId} from '../contracts/records.mjs'
import {readCartridge} from './identity.mjs'
import {systemProfile} from './profile.mjs'

const revision = '61d40c753596cea0895701c3a8d27c50714b21b3'
const hostDigest = 'e99f1ca5c41ff3694aa3276e5f6af49895bf69288532f7fc2ed92d916ba96bfd'
const coreDigest = 'd6f986f674da30481362cea115c94bab442a88722eba8d40d42ffaf2f0bcac39'
const options = Object.freeze({fceumm_region:'NTSC'})
export const fceumm = Object.freeze({platform:'darwin', arch:'arm64', hostDigest, core:'fceumm.dylib',
  coreDigest, library:'FCEUmm', version:'(SVN) ' + revision, options})
export const nesBuild = Object.freeze({adapter:'libretro', revision, patch:checksum(JSON.stringify([hostDigest,coreDigest])),
  abi:1, serialization:1, options:checksum(JSON.stringify(options))})
const buildId = fingerprintId(nesBuild)

const {l, r, ...bindings} = gbaBindings
const mode = {width:256, height:240, aspect:128 / 105, fps:1008307711 / 16777215, sampleRate:48000, channels:2}
// FCEUmm serializes volatile CHR RAM with its own record header.
const chrRomState = 25272, chrRamState = 33472

// Diagnostic only. Require an unambiguous iNES header and its exact payload,
// including any trainer, even for cartridges outside the playable size range.
function unsupportedMapper(header, size) {
  if (header.length < 16 || header.readUInt32BE(0) !== 0x4e45531a || !header[4] ||
      (header[7] & 12) || header.subarray(12,16).some(Boolean)) return
  const trainer = header[6] & 4 ? 512 : 0
  if (size !== 16 + trainer + header[4]*16384 + header[5]*8192) return
  const mapper = (header[7] & 0xf0) | (header[6] >> 4)
  if (mapper) return 'Unsupported NES mapper '+mapper+'. Choose a plain NTSC iNES game with mapper 0.'
}

export const nes = systemProfile({
  id:'nes', name:'Nintendo Entertainment System', extension:'.nes', firmware:'none', bindings, speeds:[1, 4],
  ...mode, modes:[mode], minBytes:16 + 16384, maxBytes:16 + 32768 + 8192,
  probe: (path, options) => readCartridge(path, nes, '16400 through 40976 bytes', options),
  explainHeader:unsupportedMapper,
  validate(rom) {
    const prg = rom[4], chr = rom[5]
    // Only the mirroring bit may vary. No battery, trainer, four-screen,
    // mapper, console variant, extra RAM, PAL or extended header.
    if (rom[0] !== 0x4e || rom[1] !== 0x45 || rom[2] !== 0x53 || rom[3] !== 0x1a ||
        rom[6] > 1 || rom.subarray(7,16).some(Boolean) || (prg !== 1 && prg !== 2) || chr > 1 ||
        rom.length !== 16 + prg * 16384 + chr * 8192)
      throw Error('Expected a plain NTSC iNES mapper 0 cartridge.')
  },
  clock:'none', memory:['none'],
  save: {
    stateBase:chrRomState, stateBytes: () => chrRomState, clockFormat:'none', memorySizes:{none:[0]},
    maxima:{state:chrRamState, battery:0, clock:0},
    accepts: build => fingerprintId(build) === buildId,
    portable: () => false,
    layout(kind, clock, size, state) {
      expect(kind === 'none' && clock === 'none' && size === 0, 'cartridge')
      expect(state === chrRomState || state === chrRamState, 'state length')
      return state
    }
  }
})
