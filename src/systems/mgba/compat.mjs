import {checkGenerationCapture as checkGeneration, checksum, fingerprintId, manifestCodecFor,
  manifestPart as checkPart} from '../../contracts/records.mjs'
import {generationSnapshot as generation, sealSnapshot as seal, verifySnapshot as verify}
  from '../../contracts/snapshot.mjs'
import {gba} from '../profile.mjs'
import {gb, gbc} from '../gb-profile.mjs'
export {timedCapture} from '../../contracts/snapshot.mjs'

export const gbaSave = gba.save

// Historical v1 GBA manifests can describe other serializers. Only a directed
// restore route can authorize their build. A legacy writer has no GB build.
export function saveProfile(system, build) {
  if (system === gba.id && build?.adapter !== 'mgba-gb') return gbaSave
  const rules = system === gb.id ? gb.save : system === gbc.id ? gbc.save : null
  if (rules && build && rules.accepts(build)) return rules
  if ((rules || system === gba.id) && (build?.adapter === 'mgba' || build?.adapter === 'mgba-gb'))
    throw Object.assign(Error('Invalid save build'), {code:'EINCOMPATIBLE'})
  throw Object.assign(Error('Invalid save system'), {code:'EUNSUPPORTED'})
}

export const manifestCodec = manifestCodecFor(saveProfile)
export const manifestPart = (manifest, part) => checkPart(manifest, part, saveProfile)
export const checkGenerationCapture = (snapshot, game) => checkGeneration(snapshot, game, saveProfile)
export const generationSnapshot = (data, ref) => generation(data, ref, saveProfile)
export const sealSnapshot = snapshot => seal(snapshot, saveProfile)
export const verifySnapshot = (snapshot, game, info) => verify(snapshot, game, info, saveProfile)

const linux = process.platform === 'linux'
export const cmakeOptions = Object.freeze([
  ...(linux ? ['-DCMAKE_POSITION_INDEPENDENT_CODE=ON', '-DBUILD_LTO=OFF'] : []),
  '-DCMAKE_BUILD_TYPE=Release', '-DSKIP_LIBRARY=ON', '-DDISABLE_DEPS=ON',
  '-DENABLE_DEBUGGERS=OFF', '-DBUILD_QT=OFF', '-DBUILD_SDL=OFF', '-DENABLE_SCRIPTING=OFF',
  '-DENABLE_GDB_STUB=OFF', '-DBUILD_LIBRETRO=ON', '-DLIBRETRO_STATIC=ON'
])

const batteryPatch = '1380565eb817d387e52eeb5c0b304536817a6779d8e8913330a0b45d6ff28c43'

export const coreSettings = Object.freeze({cmakeOptions, bios: 'internal', coreOptions: 'defaults',
  batteryPatch, clock: 'RTC1:offset-i64le:last-latch-i64le'})
export const bridgeFlags = Object.freeze(['-std=c11', '-dynamiclib', '-O3', '-Wall', '-Wextra', '-Werror'])
export const bridgeFrameworks = Object.freeze(['CoreFoundation', 'AudioToolbox', 'AudioUnit', 'CoreAudio'])

// Reviewed separately from the save identity. A source move must preserve both.
export const abi3Inputs = '133e2e81286dd4dac679dbfe65bdb5521179b9df64b5044c6e8a528068706722'

// Fingerprint both translation units and the cartridge clock wire format.
export const expectedBuild = Object.freeze({
  adapter: 'mgba', revision: '0756cfb071bf1031b60777cfa02efa360a015c32',
  patch: 'dab354b21956a6f5ec3f4db58730a6b5d594597239056138de5869285fb7144c',
  abi: 3, serialization: 11,
  options: checksum(JSON.stringify(coreSettings))
})

// Pin each destination independently of the current build constants.
// Updating a linker flag cannot silently approve a new upgrade route.
const installed = '8d97d2147564111db91b53c859ad4af3b2a6c47150274da094ee7737f6a52a8d'
const phaseZero = '208a0c17c5d339ba4063fbeea73c999f0eb4eac5a3c6289628c0ab299d538341'
const linuxGba = '15d50c98692d23934702556f2b15793295edd10ebd17b8f601227323255e8044'
// WIN05 compatibility pin, independent of the post-link bridge.dll digest.
export const windowsGba = '778d41518caac133fd5fb02ce37a4f3ebefd180bab12bdd85cd0e9cf81462dd3'
const windowsSources = Object.freeze([Object.freeze({fingerprint:windowsGba, loader:'gba-v11'})])
const original = Object.freeze({fingerprint: installed, loader: 'gba-v11'})
const current = Object.freeze({fingerprint: phaseZero, loader: 'gba-v11'})
const generationRoutes = new Map([
  [installed, Object.freeze([original])],
  [phaseZero, Object.freeze([original, current])],
  [linuxGba, Object.freeze([Object.freeze({fingerprint:linuxGba, loader:'gba-v11'})])]
])

export function compatibleSources(system, destinationFingerprint) {
  if (system !== 'gba') return []
  if (process.platform === 'win32') return destinationFingerprint === windowsGba ? windowsSources : []
  return generationRoutes.get(destinationFingerprint) ?? []
}

// The first flat writer had no fingerprint or RTC extension. Historical
// intermediate builds verified only on ABI 3 gain no transitive route.
const flat = '12bbcd2dfb2880f4c3c2a15668448636048c6186d7c9af482dab324971e07f58'
const typed = 'd4b716c01abbd033bb0a80f20f7237b203d8c5fda923c2c082634bafadda0d2d'
const clock = 'c6cebfec53a4fceaa19ee7d03f3770e6f6f8834d18dd40cb99030d2be50f2f34'
const firstAudio = '9f51a210513b703dac299ea033120e6cc2b1a48e7946c20a823c2b0b02674fc3'

export function acceptsFlatSource(saved, build) {
  const destination = fingerprintId(build)
  const routes = compatibleSources('gba', destination)
  if (destination === linuxGba || destination === windowsGba) return false // No legacy writer.
  if (!routes.length || saved.build !== build.revision) return false
  const id = Object.hasOwn(saved, 'fingerprint') ? fingerprintId(saved.fingerprint) : flat
  if (id === flat) return saved.clock == null
  if (destination === installed && (id === clock || id === firstAudio ||
      (id === typed && saved.clock == null))) return true
  return id === destination
}

// Only in the private adapter build. Native file trailers would write
// directly into the next bank of our fixed-capacity libretro mapping.
export function patchBattery(original) {
  const start = original.indexOf('void GBASavedataRTCWrite(')
  const end = original.indexOf('void GBASavedataSerialize(')
  if (start < 0 || end <= start || !original.slice(start, end).includes('void GBASavedataRTCRead('))
    throw Error('Unexpected mGBA clock source')
  const patched = original.slice(0, start) +
    'void GBASavedataRTCWrite(struct GBASavedata* savedata) { UNUSED(savedata); }\n' +
    'void GBASavedataRTCRead(struct GBASavedata* savedata) { UNUSED(savedata); }\n\n' +
    original.slice(end)
  if (checksum(patched) !== batteryPatch) throw Error('Unexpected battery patch fingerprint')
  return patched
}

export function patchRestore(original) {
  const before = 'mCoreLoadStateNamed(core, vfm, SAVESTATE_RTC)'
  const after = 'mCoreLoadStateNamed(core, vfm, SAVESTATE_SAVEDATA | SAVESTATE_RTC)'
  if (original.split(before).length !== 2) throw Error('Unexpected mGBA restore source')
  // Libretro reports the same length for an undetected cartridge and
  // 128 KiB flash. Read the live enum from this pinned translation unit.
  const converter = 'static struct LibretroAudioConverter audioConverter;'
  const convert = 'audioConverterProcess(&audioConverter, coreSamples, read, audioSampleBuffer);'
  const rateChange = 'static void _audioRateChanged(struct mAVStream* stream, unsigned rate) {'
  if ([converter, 'size_t produced = ' + convert, rateChange].some(site => original.split(site).length !== 2))
    throw Error('Unexpected mGBA audio source')
  const patched = original.replace(before, after)
    .replace(converter, converter + '\nstatic size_t tamesPrefix;\nstatic bool tamesAwaitingBlock;')
    .replace(rateChange, rateChange + `
    // SOUNDBIAS rescales sampleIndex without rewriting the incomplete
    // block. Once that block is queued its old prefix is immutable.
    if (tamesAwaitingBlock && core->platform(core) == mPLATFORM_GBA &&
        !mAudioBufferAvailable(core->getAudioBuffer(core))) {
        tamesPrefix = ((struct GBA*) core->board)->audio.sampleIndex;
    }`)
    .replace('size_t produced = ' + convert, `size_t skip = read < tamesPrefix ? read : tamesPrefix;
            tamesAwaitingBlock = false;
            tamesPrefix -= skip;
            if (read == skip) continue;
            size_t produced = audioConverterProcess(&audioConverter, coreSamples + 2 * skip,
                                                     read - skip, audioSampleBuffer);`) + `
void tames_reset_audio(int hardwareReset) {
    if (!core || core->platform(core) != mPLATFORM_GBA) return;
    // The frontend still has to seed the full 128 KiB mapping before
    // cartridge detection narrows it. A cold stream has nothing to drain.
    if (deferredSetup) {
        tamesAwaitingBlock = false;
        tamesPrefix = 0;
        return;
    }
    mAudioBufferClear(core->getAudioBuffer(core));
    audioConverterReset(&audioConverter, core->audioSampleRate(core));
    audioLowPassLeftPrev = audioLowPassRightPrev = 0;
    // currentSamples belongs to the hardware. Ignore only the existing
    // part when the next block arrives, leaving sampleIndex and time alone.
    struct GBAAudio* audio = &((struct GBA*) core->board)->audio;
    tamesPrefix = audio->sampleIndex;
    tamesAwaitingBlock = !hardwareReset;
    // A full console reset schedules an immediate block before generating
    // new samples. Only that reset can discard the old hardware contents.
    if (hardwareReset) memset(audio->currentSamples, 0, sizeof(audio->currentSamples));
}

int tames_ram_type(void) {
    if (!core || core->platform(core) != mPLATFORM_GBA) return -2;
    return ((struct GBA*) core->board)->memory.savedata.type;
}

int tames_clock(int64_t pair[2], int restore) {
    if (!core || core->platform(core) != mPLATFORM_GBA) return -1;
    if (deferredSetup) _doDeferredSetup();
    struct GBACartridgeHardware* hw = &((struct GBA*) core->board)->memory.hw;
    if (!(hw->devices & HW_RTC)) return 0;
    if (restore) {
        hw->rtc.offset = pair[0];
        hw->rtc.lastLatch = pair[1];
    } else {
        pair[0] = hw->rtc.offset;
        pair[1] = hw->rtc.lastLatch;
    }
    return 1;
}

void tames_civil_time(int64_t milliseconds) {
    core->rtc.override = milliseconds < 0 ? RTC_NO_OVERRIDE : RTC_FIXED;
    core->rtc.value = milliseconds < 0 ? 0 : milliseconds;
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

export const candidateFrameworks = Object.freeze(linux ? [] : ['CoreFoundation'])
// Keep libretro and the emulator's internal symbols private to this image.
export const candidateFlags = Object.freeze(linux
  ? ['-std=c11', '-shared', '-fPIC', '-O3', '-Wall', '-Wextra', '-Werror', '-Wl,-z,defs', '-Wl,--exclude-libs,ALL']
  : [...bridgeFlags,
  '-install_name', '@rpath/bridge.dylib', '-Wl,-exported_symbol,_gba_*'])

// Select the controller from a verified v11 checkpoint before any game code
// runs. A flash or EEPROM game can have outgrown its power-on hardware rule.
// Bind the resulting device to the same mapping libretro exposes for readback.
export function patchCandidateRestore(original) {
  const patched = patchRestore(original) + `
int tames_prepare_seed(int type, unsigned length) {
    if (!core || core->platform(core) != mPLATFORM_GBA || deferredSetup || !savedata) return 0;
    struct GBASavedata* save = &((struct GBA*) core->board)->memory.savedata;
    const enum GBASavedataType target = (enum GBASavedataType) type;
    if (!save->vf || (save->type != GBA_SAVEDATA_AUTODETECT && save->type != target &&
        !(save->type == GBA_SAVEDATA_FLASH512 && target == GBA_SAVEDATA_FLASH1M) &&
        !(save->type == GBA_SAVEDATA_EEPROM512 && target == GBA_SAVEDATA_EEPROM))) return 0;
    GBASavedataForceType(save, target);
    return save->type == target && save->data == savedata && GBASavedataSize(save) == length;
}
`
  if (checksum(patched) !== candidateBuild.patch) throw Error('Unexpected candidate restore patch fingerprint')
  return patched
}

// Stage an independent ABI 4 GBA candidate without altering ABI 3 pins.
export const abi4Inputs = linux ? '7c3b2e08c078b1ac87a402e1fc34cdaf61f9bfbad0c22cfdd8fa8ecf4bec00c3' : 'eeecdd48fbe5fdf50f09c3b4ab1e54d568f060d1d28904f73975f64d179b8af7'

export const candidateBuild = Object.freeze({
  ...expectedBuild,
  patch: '161205df75c265c0a30a03fa09272036cfb7281183e10119ad27f324287d7bf4',
  options: checksum(JSON.stringify({coreSettings, candidateFlags, candidateFrameworks})),
  abi: 4
})

export function verifyCandidateBuild(build) {
  if (process.platform === 'win32') {
    if (fingerprintId(build) !== windowsGba)
      throw Error('The loaded mGBA library is incompatible. Restore the original Windows build.')
  } else if (fingerprintId(build) !== fingerprintId(candidateBuild))
    throw Error('The loaded mGBA library is incompatible. Run npm run core.')
  return Object.freeze({...build})
}

// Frozen settings identify historical GB and GBC saves.
export const gbSettings = Object.freeze({
  cmakeOptions: Object.freeze([...cmakeOptions.slice(1), '-DCMAKE_BUILD_TYPE=MinSizeRel',
    '-DM_CORE_GB=ON', '-DM_CORE_GBA=OFF', '-DUSE_LZMA=OFF', '-DSKIP_GIT=ON']),
  flags: Object.freeze([...bridgeFlags, '-install_name', '@rpath/gb-bridge.dylib',
    '-Wl,-exported_symbol,_gb_*']),
  frameworks: candidateFrameworks,
  models: Object.freeze({gb: 'DMG', gbc: 'CGB'}),
  borders: false, bios: 'internal', state: 'gb-v3-raw', sampleRate: 131072, ram: 'mapped-banks-v1',
  clock: 'M3C1:model:edge:sub-ms-u16le:civil-ms-u64le:live:latched'
})

export const gbBuild = Object.freeze({
  adapter: 'mgba-gb', revision: expectedBuild.revision, abi: 4, serialization: 3,
  patch: 'bc908ce1b5c36a692c86824d88a283ccea774b6bfa0b968adb6fc8650fadb482',
  options: checksum(JSON.stringify(gbSettings))
})
