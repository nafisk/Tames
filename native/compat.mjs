import {checksum, fingerprintId} from '../storage/schema.mjs'

export const cmakeOptions = Object.freeze([
  '-DCMAKE_BUILD_TYPE=Release', '-DSKIP_LIBRARY=ON', '-DDISABLE_DEPS=ON',
  '-DENABLE_DEBUGGERS=OFF', '-DBUILD_QT=OFF', '-DBUILD_SDL=OFF', '-DENABLE_SCRIPTING=OFF',
  '-DENABLE_GDB_STUB=OFF', '-DBUILD_LIBRETRO=ON', '-DLIBRETRO_STATIC=ON'
])

// The patched translation unit, not just the upstream Git revision, affects
// how an emulator seeds cartridge memory during checkpoint restore.
export const expectedBuild = Object.freeze({
  adapter: 'mgba', revision: '0756cfb071bf1031b60777cfa02efa360a015c32',
  patch: '3b92b3f4465c3f196783bb91224bb31be7f18b48b5b6fa2e16c3cff19943bc59',
  abi: 1, serialization: 11,
  options: checksum(JSON.stringify({cmakeOptions, bios: 'internal', coreOptions: 'defaults'}))
})

export function patchRestore(original) {
  const before = 'mCoreLoadStateNamed(core, vfm, SAVESTATE_RTC)'
  const after = 'mCoreLoadStateNamed(core, vfm, SAVESTATE_SAVEDATA | SAVESTATE_RTC)'
  if (original.split(before).length !== 2) throw Error('Unexpected mGBA restore source')
  // Libretro reports the same length for an undetected cartridge and
  // 128 KiB flash. Read the live enum from this pinned translation unit.
  const patched = original.replace(before, after) + `
int tames_ram_type(void) {
    if (!core || core->platform(core) != mPLATFORM_GBA) return -2;
    return ((struct GBA*) core->board)->memory.savedata.type;
}
`
  if (checksum(patched) !== expectedBuild.patch) throw Error('Unexpected restore patch fingerprint')
  return patched
}

export function verifyBuild(build) {
  if (fingerprintId(build) !== fingerprintId(expectedBuild))
    throw Error('The loaded mGBA library is incompatible. Run npm run core.')
  return Object.freeze({...build})
}
