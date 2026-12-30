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
// MMC3 adds bank, mirroring and IRQ registers to the CHR ROM state.
const chrRomState = 25272, chrRamState = 33472, mmc3State = 25351
const minBytes = 16 + 16384, maxBytes = 16 + 512 * 1024 + 256 * 1024

function cartridgeState(header) {
  const prg = header[4], chr = header[5]
  // Plain iNES only. Allow either mirroring bit, no other board options.
  if (header.subarray(7,16).some(Boolean)) return
  if (header[6] <= 1 && (prg === 1 || prg === 2) && chr <= 1)
    return chr ? chrRomState : chrRamState
  if ((header[6] === 0x40 || header[6] === 0x41) &&
      [2,4,8,16,32].includes(prg) && [1,2,4,8,16,32].includes(chr))
    return mmc3State
}

// Diagnostic only. Require an unambiguous iNES header and its exact payload,
// including any trainer, even for cartridges outside the playable size range.
function unsupportedMapper(header, size, nromOnly = false) {
  if (header.length < 16 || header.readUInt32BE(0) !== 0x4e45531a || !header[4] ||
      (header[7] & 12) || header.subarray(12,16).some(Boolean)) return
  const trainer = header[6] & 4 ? 512 : 0
  if (size !== 16 + trainer + header[4]*16384 + header[5]*8192) return
  const mapper = (header[7] & 0xf0) | (header[6] >> 4)
  if (mapper && nromOnly)
    return 'Unsupported NES mapper '+mapper+'. Choose a plain NTSC iNES game with mapper 0.'
  if (mapper === 4) {
    if (!cartridgeState(header))
      return 'Unsupported NES mapper 4 layout. Choose mapper 0 or plain NTSC MMC3 with CHR ROM and no battery or trainer.'
  } else if (mapper) return 'Unsupported NES mapper '+mapper+'. Choose a plain NTSC iNES game with mapper 0 or 4.'
}

export const nes = systemProfile({
  id:'nes', name:'Nintendo Entertainment System', extension:'.nes', firmware:'none', bindings, speeds:[1, 4],
  ...mode, modes:[mode], minBytes, maxBytes,
  probe: (path, options) => readCartridge(path, nes, minBytes+' through '+maxBytes+' bytes', options),
  explainHeader:(header,size) => unsupportedMapper(header,size),
  validate(rom) {
    if (rom[0] !== 0x4e || rom[1] !== 0x45 || rom[2] !== 0x53 || rom[3] !== 0x1a ||
        !cartridgeState(rom) || rom.length !== 16 + rom[4] * 16384 + rom[5] * 8192)
      throw Error('Expected a plain NTSC iNES mapper 0 or mapper 4 cartridge.')
  },
  clock:'none', memory:['none'],
  save: {
    stateBase:chrRomState, stateBytes: () => chrRomState, clockFormat:'none', memorySizes:{none:[0]},
    maxima:{state:chrRamState, battery:0, clock:0},
    accepts: build => fingerprintId(build) === buildId,
    portable: () => false,
    layout(kind, clock, size, state, rom) {
      expect(kind === 'none' && clock === 'none' && size === 0, 'cartridge')
      // Stored manifests have no ROM. At load, require the specific board's size.
      expect([chrRomState, chrRamState, mmc3State].includes(state) &&
        (!rom || state === cartridgeState(rom)), 'state length')
      return state
    }
  }
})

// The private Windows registration supplies the pre-link build and both
// post-link hashes. An input-only profile cannot infer a Mac build ID.
export const windowsNesInputs = '080e6d6d092305d73f998c12f87984e93303f6cd074320431a714065f4476940'

export function windowsFceumm(images) {
  return Object.freeze({...fceumm,platform:'win32',arch:'x64',core:'fceumm.dll',
    hostDigest:images['libretro-host.dll'],coreDigest:images['fceumm.dll']})
}

export function windowsNes(build) {
  const id = build && fingerprintId(build)
  if (build) expect(id !== buildId && id === fingerprintId({...nesBuild,patch:build.patch}), 'Windows NES build')
  const profile = systemProfile({...nes,
    probe:(path,options) => readCartridge(path,profile,minBytes+' through '+maxBytes+' bytes',options),
    explainHeader:(header,size) => unsupportedMapper(header,size,true),
    validate(rom) {
      if (rom[6] > 1 || rom.subarray(7,16).some(Boolean))
        throw Error('Expected a plain NTSC iNES mapper 0 cartridge without battery or trainer.')
      nes.validate(rom)
    },
    save:{...nes.save,
      accepts: candidate => fingerprintId(candidate) === id,
      layout(kind,clock,size,state,rom) {
        expect(state !== mmc3State,'state length')
        return nes.save.layout(kind,clock,size,state,rom)
      }
    }
  })
  return profile
}
