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
const original = Object.freeze({fingerprint: installed, loader: 'gba-v11'})
const current = Object.freeze({fingerprint: phaseZero, loader: 'gba-v11'})
const generationRoutes = new Map([
  [installed, Object.freeze([original])],
  [phaseZero, Object.freeze([original, current])],
  [linuxGba, Object.freeze([Object.freeze({fingerprint:linuxGba, loader:'gba-v11'})])]
])

export function compatibleSources(system, destinationFingerprint) {
  return system === 'gba' ? generationRoutes.get(destinationFingerprint) ?? [] : []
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
  if (destination === linuxGba) return false // No legacy Linux writer.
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
  if (fingerprintId(build) !== fingerprintId(candidateBuild))
    throw Error('The loaded mGBA library is incompatible. Run npm run core.')
  return Object.freeze({...build})
}

// One GB family image. The profile supplies the model, never a library path.
// The pinned CMake release target forces Apple LTO and embeds absolute paths
// in the archive. MinSizeRel keeps NDEBUG and libretro's own final -O3.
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

export const gbInputs = '9760e807b0739bb39852d089db94adceb467d27589558d575caa5935fb71dd6f'
export const gbBuild = Object.freeze({
  adapter: 'mgba-gb', revision: expectedBuild.revision, abi: 4, serialization: 3,
  patch: 'bc908ce1b5c36a692c86824d88a283ccea774b6bfa0b968adb6fc8650fadb482',
  options: checksum(JSON.stringify(gbSettings))
})

// The pinned frontend mixes unguarded GBA solar hardware, flash and VRAM
// into its GB target. Leave SRAM owned by the GB core and expose no RTC tail.
export function patchGbCore(original) {
  if (checksum(original) !== '79f25f38e20efa0507b59ab513b5528afe8957e74f764cebff96b53b0ca62c63')
    throw Error('Unexpected GB libretro source fingerprint')
  const patched = original
    .replace(/^static .*GBALuminanceSource.*;\n/gm, '')
    .replace(/\tluxLevel = 0;[\s\S]*?(?=\tstruct retro_log_callback log;)/, '')
    .replace(/static void _updateLux\([\s\S]*?(?=static void _updateCamera\()/, '')
    .replace('static uint8_t luxLevel;\n', '')
    .replace('struct VFile* save = VFileFromMemory(savedata, GBA_SIZE_FLASH1M);', '')
    .replaceAll('core->reset(core);', 'core->reset(core);\n\tsavedata = ((struct GB*) core->board)->memory.sram;')
    .replace(/\tif \(!core->loadSave\(core, save\)\) \{[^}]*\}\n/, '')
    .replace(/\tsavedata = anonymousMemoryMap\(GBA_SIZE_FLASH1M\);\n[^\n]*\n/, '')
    .replace('mappedMemoryFree(savedata, GBA_SIZE_FLASH1M);', '')
    .replace(/case RETRO_MEMORY_RTC:[\s\S]*?(?=case RETRO_MEMORY_SYSTEM_RAM:)/g, '')
    // The validated profile already selected GB. Automatic logo detection
    // would reject original cartridges whose logo area is blank.
    .replace('core = mCoreFindVF(rom);', 'core = GBCoreCreate();')
    .replace('core->loadROM(core, rom);', 'if (!core->loadROM(core, rom)) { retro_unload_game(); return false; }')
    .replace('return GBA_SIZE_VRAM;', 'return GB_SIZE_VRAM;')
    .replace('"gba|gb|gbc|sgb"', '"gb|gbc"') + `
#if !defined(M_CORE_GB) || defined(M_CORE_GBA)
#error Expected the GB-only core
#endif

#include <mgba/internal/gb/serialize.h>

int tames_gb_model(void) {
    if (!core || core->platform(core) != mPLATFORM_GB) return -1;
    if (deferredSetup) _doDeferredSetup();
    struct GB* gb = core->board;
    return gb->video.sgbBorders ? -1 : (int)gb->model;
}

int tames_gb_reset_audio(int hardware) {
    struct GB* gb = core->board;
    mAudioBufferClear(core->getAudioBuffer(core));
    audioLowPassLeftPrev = audioLowPassRightPrev = 0;
    // A console reset schedules a block at cycle zero, before it is refilled.
    if (hardware) memset(gb->audio.currentSamples, 0, sizeof(gb->audio.currentSamples));
    return gb->audio.sampleIndex;
}

// The active bank is a window onto the same allocation as the full save.
int tames_gb_map(uint8_t** ram, size_t* size) {
    if (!core || deferredSetup || core->platform(core) != mPLATFORM_GB) return -1;
    const struct GB* gb = core->board;
    const struct GBMemory* memory = &gb->memory;
    if (gb->gbx.romSize || gb->sramVf) return -1;
    if (gb->sramSize) {
        if (!memory->sram || gb->sramSize % GB_SIZE_EXTERNAL_RAM ||
            (size_t) memory->sramCurrentBank >= gb->sramSize / GB_SIZE_EXTERNAL_RAM ||
            memory->sramBank != memory->sram + memory->sramCurrentBank * GB_SIZE_EXTERNAL_RAM) return -1;
    } else if (memory->sram || memory->sramBank || memory->sramCurrentBank) return -1;
    *ram = memory->sram;
    *size = gb->sramSize;
    return memory->mbcType;
}

#include <mgba/internal/sm83/sm83.h>

static GBMemoryBankControllerWrite originalMbc3;
static uint8_t liveRtc[5];
static uint16_t subMs;
static uint64_t civilMs;

static bool validRtc(const uint8_t *r) {
    return r[0] < 60 && r[1] < 60 && r[2] < 24 && !(r[4] & 0x3e);
}

static void clockMbc3(struct GB *gb, uint16_t address, uint8_t value) {
    struct GBMemory *m = &gb->memory;
    if (address >= 0x6000 && address < 0x8000) {
        if (!m->rtcLatched && value == 1) memcpy(m->rtcRegs, liveRtc, 5);
        m->rtcLatched = value != 0;
    } else if (address >= 0xa000 && address < 0xc000) {
        // Only the redirected register write below can reach this with RAM enabled.
        if (!m->directSramAccess && m->sramAccess && m->activeRtcReg < 5) {
            static const uint8_t mask[5] = {63, 63, 31, 255, 0xc1};
            liveRtc[m->activeRtcReg] = value & mask[m->activeRtcReg];
            if (!m->activeRtcReg) subMs = 0;
        }
    } else {
        originalMbc3(gb, address, value);
    }
}

static void clockStore8(struct SM83Core *cpu, uint16_t address, int8_t value) {
    struct GBMemory *m = &((struct GB *)cpu->master)->memory;
    if (address >= 0xa000 && address < 0xc000 && m->rtcAccess) {
        // Route through mbcWrite after GBStore8's DMA checks. Ordinary reads
        // still see m->rtcRegs. Direct SRAM writes never touch the live bank.
        m->rtcAccess = m->directSramAccess = false;
        GBStore8(cpu, address, value);
        m->rtcAccess = m->directSramAccess = true;
    } else {
        GBStore8(cpu, address, value);
    }
}

// Invoke once after deferred setup and again after each hardware reset.
int tames_gb_clock_init(void) {
    struct GB *gb = core->board;
    struct GBMemory *m = &gb->memory;
    if (m->mbcType != GB_MBC3_RTC) return 0;
    if (!m->directSramAccess || !m->mbcWrite || m->mbcWrite == clockMbc3 ||
        (gb->cpu->memory.store8 != GBStore8 && gb->cpu->memory.store8 != clockStore8)) return -1;
    originalMbc3 = m->mbcWrite;
    m->mbcWrite = clockMbc3;
    gb->cpu->memory.store8 = clockStore8;
    memset(liveRtc, 0, 5);
    memset(m->rtcRegs, 0, 5);
    m->rtcLatched = true; // require a zero before the first rising edge
    m->rtcLastLatch = 0;
    subMs = civilMs = 0;
    return 1;
}

// Modes 0, 1 and 2 read, seed and advance respectively. The JS clock owns
// all elapsed-time arithmetic. The native core handles cartridge bus writes.
int tames_gb_clock(uint8_t *b, unsigned len, int mode) {
    struct GB *gb = core->board;
    struct GBMemory *m = &gb->memory;
    if (!b || len != 26) return -1;
    if (m->mbcType != GB_MBC3_RTC) return mode ? -1 : 0;
    if (m->mbcWrite != clockMbc3 || gb->cpu->memory.store8 != clockStore8 ||
        m->activeRtcReg > 4 || m->rtcLastLatch != 0) return -1;
    if (!mode) {
        if (!validRtc(liveRtc) || !validRtc(m->rtcRegs)) return -1;
        memcpy(b, "M3C1", 4);
        b[4] = gb->model;
        b[5] = m->rtcLatched;
        memcpy(b + 6, &subMs, 2);
        memcpy(b + 8, &civilMs, 8);
        memcpy(b + 16, liveRtc, 5);
        memcpy(b + 21, m->rtcRegs, 5);
        return 1;
    }
    uint16_t phase;
    uint64_t stamp;
    memcpy(&phase, b + 6, 2);
    memcpy(&stamp, b + 8, 8);
    if (memcmp(b, "M3C1", 4) || b[4] != gb->model || b[5] > 1 || phase >= 1000 ||
        stamp > 8640000000000000ULL || !validRtc(b + 16) || !validRtc(b + 21)) return -1;
    if (mode == 2 && (stamp <= civilMs || b[5] != m->rtcLatched ||
        memcmp(b + 21, m->rtcRegs, 5) || ((b[20] ^ liveRtc[4]) & 0x40) ||
        ((liveRtc[4] & 0x40) && (phase != subMs || memcmp(b + 16, liveRtc, 5))))) return -1;
    subMs = phase;
    civilMs = stamp;
    memcpy(liveRtc, b + 16, 5);
    memcpy(m->rtcRegs, b + 21, 5);
    m->rtcLatched = b[5];
    return 1;
}

// The state must contain the same held latch as the separately seeded clock.
static bool clockStateMatches(const struct GB *gb, const struct GBSerializedState *state) {
    const GBSerializedMemoryFlags flags = state->memory.flags;
    return gb->memory.mbcType != GB_MBC3_RTC ||
        (!state->memory.rtc.lastLatch && gb->memory.rtcLatched == GBSerializedMemoryFlagsGetRtcLatched(flags) &&
         !memcmp(gb->memory.rtcRegs, state->memory.rtcRegs, 5));
}

// Keep battery banks and civil time outside the fixed-size machine state.
int tames_gb_state(void* bytes, unsigned len, int restore) {
    if (!bytes || len != sizeof(struct GBSerializedState) || len != core->stateSize(core)) return 0;
    struct GBSerializedState* state = bytes;
    struct GB* gb = core->board;
    if (!restore) {
        memset(bytes, 0, len);
        return core->saveState(core, bytes);
    }
    if (state->versionMagic != GBSavestateMagic + GBSavestateVersion ||
        state->romCrc32 != gb->romCrc32 || state->model != gb->model ||
        state->audio2.sampleIndex >= GB_MAX_SAMPLES ||
        GBSerializedMemoryFlagsGetActiveRtcReg(state->memory.flags) >= sizeof(gb->memory.rtcRegs) ||
        (gb->memory.mbcType == GB_MBC1 &&
         state->memory.mbc1.multicartStride != gb->memory.mbcState.mbc1.multicartStride)) return 0;
    const unsigned bank = state->memory.sramCurrentBank;
    if (gb->sramSize ? bank >= gb->sramSize / GB_SIZE_EXTERNAL_RAM : bank != 0) return 0;
    return clockStateMatches(gb, state) && core->loadState(core, bytes) &&
           gb->memory.sramCurrentBank == (int) bank;
}

int tames_gb_models(void) {
    return GBNameToModel("DMG") == GB_MODEL_DMG && GBNameToModel("CGB") == GB_MODEL_CGB;
}
`
  if (checksum(patched) !== gbBuild.patch) throw Error('Unexpected GB core patch fingerprint')
  return patched
}

export function verifyGbBuild(build) {
  if (fingerprintId(build) !== fingerprintId(gbBuild))
    throw Error('The GB bridge is incompatible. Run npm run core.')
  return Object.freeze({...build})
}

// Independent of the writable cache receipt. Recheck both on this toolchain
// when changing a native input, compiler, linker or SDK.
export const gbArchiveHash = 'f156baac59c8c6dab68a160df930f43cb1043f20ec3a280a8b6be0a4af98160f'
export const gbBridgeHash = '524cdb8b6acfdae08786676587fe3c6e9791343efa18c48fc39860c71908b48c'
