import assert from 'node:assert/strict'
import {execFileSync} from 'node:child_process'
import {dlopen} from 'node:ffi'
import {readFileSync, writeFileSync} from 'node:fs'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {test} from 'node:test'
import {checksum} from '../../src/contracts/records.mjs'
import {sealSnapshot, timedCapture} from '../../src/contracts/snapshot.mjs'
import {describeGeneration} from '../../src/data/storage/generation.mjs'
import {decodeRecord, encodeRecord} from '../../src/data/storage/schema.mjs'
import {adapterFor} from '../../src/systems/adapter.mjs'
import {gb, gbc} from '../../src/systems/gb-profile.mjs'
import {gbBridgeHash, gbBuild} from '../../src/systems/mgba/compat.mjs'
import {openGb} from '../../src/systems/mgba/gb.mjs'
import {gbSymbols} from '../../src/systems/mgba/load.mjs'
import {handheld, handheldLog} from '../fixtures/handhelds.mjs'
import {storageFixture} from '../fixtures/storage.mjs'

const root = join(import.meta.dirname, '../..')
const library = join(root, '.native/gb-bridge.dylib')

function bind() {
  assert.equal(checksum(readFileSync(library)), gbBridgeHash)
  return dlopen(library, gbSymbols)
}

function open(profile, rom, load = bind) {
  return adapterFor(profile, {open: bytes => openGb(load, profile, bytes)}).open(rom)
}

function log(snapshot) {
  return handheldLog(snapshot.payloads.state.subarray(0x4400, 0x6400))
}

for (const [profile, model] of [[gb, 'dmg'], [gbc, 'cgb'], [gb, 'dual'], [gbc, 'dual']]) {
  test(profile.id + ' runs ' + model + ' with the selected boot register, full raster and stereo pitch', () => {
    const player = open(profile, handheld({model}))
    try {
      const info = player.describe()
      assert.deepEqual(info.build, gbBuild)
      assert.deepEqual([info.width, info.height, info.sampleRate, info.channels], [160, 144, 131072, 2])
      assert.ok(Math.abs(info.aspect - 10 / 9) < 0.0001)
      assert.ok(Math.abs(info.fps - 4194304 / 70224) < 0.0001)
      assert.equal(info.buttons.length, 8)
      assert.throws(() => player.step(['l']), /button/)
      assert.throws(() => player.step(['r']), /button/)
      assert.throws(() => player.capture(), {code: 'ENOFRAME'})
      for (let i = 0; i < 12; ++i) player.step()
      const previous = [0, 0], edges = [0, 0]
      let count = 0, frame
      for (let i = 0; i < 60; ++i) {
        frame = player.step()
        const {samples} = frame
        assert.equal(samples.length % 2, 0)
        count += samples.length / 2
        for (let j = 0; j < samples.length; ++j) {
          const channel = j % 2
          if (previous[channel] <= 0 && samples[j] > 0) ++edges[channel]
          previous[channel] = samples[j]
        }
      }
      assert.ok(Math.abs(count - 60 * 70224 / 32) <= 512)
      for (const [channel, hz] of [256, 512].entries())
        assert.ok(Math.abs(edges[channel] * 131072 / count - hz) < 2, 'channel ' + channel)
      assert.equal(frame.pixels.length, 160 * 144)
      assert.equal(frame.duplicate, false)
      assert.deepEqual([0, 159, 143 * 160, 144 * 160 - 1].map(i => frame.pixels[i]),
        profile.id === 'gb' ? [0xfffffbff, 0xffadaaad, 0xff525152, 0xff000000]
          : [0xfffffbff, 0xffff0000, 0xff0000ff, 0xff000000])
      const saved = player.capture()
      assert.equal(log(saved).model, profile.model)
      assert.equal(saved.payloads.state[8], profile.id === 'gb' ? 0 : 0x80)
      assert.equal(saved.hashes.frame, checksum(frame.pixels))
      frame.pixels.fill(0)
      assert.equal(player.capture().hashes.frame, saved.hashes.frame)
      for (const [bit, key] of ['a', 'b', 'select', 'start', 'right', 'left', 'up', 'down'].entries()) {
        player.step([key])
        player.step([key])
        assert.equal(log(player.capture()).buttons, 1 << bit, key)
      }
    } finally { player.close() }
  })
}

test('incompatible headers cannot reach the selected model and failed opens release the core', () => {
  const {functions: core, lib} = bind()
  try {
    const dmg = handheld(), cgb = handheld({model: 'cgb'})
    assert.equal(core.gb_open(dmg, dmg.length, 0x80), -14)
    assert.equal(core.gb_open(cgb, cgb.length, 0), -14)
    assert.equal(core.gb_open(dmg, dmg.length, 0x20), -14)
    dmg[0x14d] ^= 1
    assert.equal(core.gb_open(dmg, dmg.length, 0), -2)
    assert.equal(core.gb_open(cgb, cgb.length, 0x80), 1)
    assert.equal(core.gb_model(), 0x80)
    assert.equal(core.gb_frame_status(), 0)
  } finally { core.gb_close(); lib.close() }
})

test('restore is frame-exact before the next step and input, reset and audio stay with the owner', () => {
  const rom = handheld({model: 'dual'})
  const first = open(gb, rom)
  let saved
  try {
    assert.throws(() => open(gbc, rom), {code: 'EBUSY'})
    for (let i = 0; i < 16; ++i) first.step()
    saved = first.capture()
    first.resetAudio()
    assert.deepEqual(first.capture().payloads, saved.payloads)
    const next = first.step(['b'])
    const resumed = first.restore(saved)
    assert.equal(resumed.samples.length, 0)
    assert.equal(checksum(resumed.pixels), saved.hashes.frame)
    assert.deepEqual(first.capture().payloads, saved.payloads)
    assert.deepEqual(first.step(['b']), next)
    first.reset()
    assert.throws(() => first.capture(), {code: 'ENOFRAME'})
    const reset = first.step()
    first.close()
    const fresh = open(gb, rom)
    try { assert.deepEqual(reset.samples, fresh.step().samples) }
    finally { fresh.close() }
  } finally { first.close() }
  const other = open(gbc, rom)
  try { assert.throws(() => other.restore(saved), {code: 'EIDENTITY'}) }
  finally { other.close() }
})

test('GB v3 manifests keep the fixed machine state and full picture separate from GBA data', () => {
  const id = '1'.repeat(32)
  for (const profile of [gb, gbc]) {
    const player = open(profile, handheld({model: 'dual'}))
    try {
      player.step()
      const capture = timedCapture(player.capture(), {frameNumber: 1, activeMs: 16, capturedAt: 1000})
      const bytes = describeGeneration(capture.game, id, null, capture)
      const record = decodeRecord(bytes, 'manifest', capture.game, id)
      assert.deepEqual(encodeRecord(record), bytes)
      assert.equal(record.payloads.state.decoded, 0x11800)
      assert.equal(record.payloads.frame.decoded, 160 * 144 * 4)
      assert.throws(() => encodeRecord({...record, game: {...capture.game, system: 'gba'}}))
      assert.throws(() => encodeRecord({...record, width: 240}))
      assert.throws(() => encodeRecord({...record, clock: 'cartridge-v1'}))
      const state = {...record.payloads.state, stored: 0x11801, decoded: 0x11801}
      assert.throws(() => encodeRecord({...record, payloads: {...record.payloads, state}}))
    } finally { player.close() }
  }
})

test('checkpoint model, version, game CRC, picture and build are checked even with new payload hashes', () => {
  const rom = handheld()
  const player = open(gb, rom)
  let saved
  try {
    for (let i = 0; i < 16; ++i) player.step()
    saved = player.capture()
  } finally { player.close() }
  const incomplete = open(gb, rom, () => {
    const {functions, lib} = bind()
    return {lib, functions: {...functions, gb_read_frame: () => 1}}
  })
  try { assert.throws(() => incomplete.restore(saved), {code: 'EFRAME'}) }
  finally { incomplete.close() }
  for (const change of [
    s => { s.payloads.state[8] = 0x80 },
    s => { s.payloads.state[0]++ },
    s => { s.payloads.state[4] ^= 1 },
    s => { s.payloads.frame[3] = 0 },
    s => { s.build.abi++ }
  ]) {
    const changed = structuredClone(saved)
    change(changed)
    const target = open(gb, rom)
    try {
      assert.throws(() => target.restore(sealSnapshot(changed)))
      assert.throws(() => target.step(), {code: 'ECLOSED'})
    } finally { target.close() }
  }
})

test('each bad readback or callback stops before the first save and releases only its own session', () => {
  const rom = handheld()
  for (const [name, value, expected] of [
    ['gb_model', 128, 'EMODEL'], ['gb_width', 161, 'EAV'], ['gb_height', 143, 'EAV'],
    ['gb_aspect', 1.5, 'EAV'], ['gb_fps', 60, 'EAV'], ['gb_sample_rate', 131073, 'EAV'],
    ['gb_step', -7, 'ECALLBACK'], ['gb_step', -8, 'EFRAME'], ['gb_step', -9, 'EFIRSTREPEAT'],
    ['gb_step', -10, 'EAUDIO'], ['gb_step', 4097, 'EAUDIO'], ['gb_step', -11, 'ENOFRAME'],
    ['gb_frame_status', 2, 'EFIRSTREPEAT'], ['gb_frame_status', 0, 'ENOFRAME']
  ]) {
    let saved = 0, closed = 0
    const inject = () => {
      const {functions, lib} = bind()
      return {lib, functions: {...functions, [name]: () => value,
        gb_save() { ++saved }, gb_close() { ++closed; functions.gb_close() }}}
    }
    assert.throws(() => {
      const player = open(gb, rom, inject)
      try { player.step(); player.capture() }
      finally { player.close() }
    }, {code: expected}, name)
    assert.deepEqual([saved, closed], [0, 1])
  }
})

test('native callbacks reject invalid AV and bad memory maps before publication', t => {
  const {root: temp, snapshot} = storageFixture(t)
  const header = execFileSync('git', ['-C', join(homedir(), 'Developer/termgba-mgba'), 'show',
    gbBuild.revision + ':src/platform/libretro/libretro.h'],
    {env: {...process.env, GIT_NO_REPLACE_OBJECTS: '1', GIT_NO_LAZY_FETCH: '1'}})
  writeFileSync(join(temp, 'libretro.h'), header)
  writeFileSync(join(temp, 'build-info.h'),
    '#define TAMES_BUILD_JSON "{}"\n#define TAMES_STATE_VERSION 3u\n')
  const binary = join(temp, 'check-gb')
  execFileSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', '-I' + temp,
    '-I' + join(root, 'native/mgba'), '-x', 'c', '-', '-o', binary], {input: String.raw`
#include <assert.h>
#include "gb-bridge.c"

const uint32_t GBSavestateMagic = 0x00400000, GBSavestateVersion = 3;
static retro_environment_t env;
static retro_video_refresh_t show;
static retro_audio_sample_batch_t send;
static struct retro_system_av_info info;
static unsigned saves, runs;
static int mode, model, prefix;
static uint8_t rom[32768] = {[0x14d] = 231}, state[STATE_BYTES];
static uint16_t raster[144][256];
static uint32_t dst[160 * 144];
static int16_t pcm[8], raw[] = {9, 8, 7, 6, 5, 4, 3, 2};
int tames_gb_model(void) { return model; }
int tames_gb_models(void) { return 1; }
int tames_gb_clock_init(void) { return 0; }
int tames_gb_clock(uint8_t *b, unsigned n, int mode) { (void)b; (void)n; (void)mode; return 0; }
int tames_gb_reset_audio(int hardware) { return hardware ? 0 : prefix; }
enum { BANK = 8192, GUARD = 8, RTC = 48 };
static uint8_t area[GUARD + BANK + RTC + GUARD], bytes[BANK];
static uint8_t *ram, *tail;
static size_t length, capacity;
static int controller, drift;
int tames_gb_map(uint8_t **base, size_t *size) {
    *base = ram; *size = capacity;
    return controller;
}
size_t retro_get_memory_size(unsigned id) {
    return id == RETRO_MEMORY_SAVE_RAM ? length : tail ? RTC : 0;
}
void *retro_get_memory_data(unsigned id) { return id == RETRO_MEMORY_SAVE_RAM ? ram : tail; }
int tames_gb_state(void *b, unsigned n, int r) {
    (void)b; (void)n; ++saves;
    if (r && drift == 1) --length;
    if (r && drift == 2) ++ram;
    if (r && drift == 3) ++controller;
    if (r && drift == 4) --capacity;
    return 1;
}
unsigned retro_api_version(void) { return RETRO_API_VERSION; }
void retro_get_system_info(struct retro_system_info *s) { s->valid_extensions = "gb|gbc"; }
void retro_get_system_av_info(struct retro_system_av_info *s) { *s = info; }
void retro_set_environment(retro_environment_t f) { env = f; }
void retro_set_video_refresh(retro_video_refresh_t f) { show = f; }
void retro_set_audio_sample_batch(retro_audio_sample_batch_t f) { send = f; }
void retro_set_audio_sample(retro_audio_sample_t f) { (void)f; }
void retro_set_input_poll(retro_input_poll_t f) { (void)f; }
void retro_set_input_state(retro_input_state_t f) { (void)f; }
void retro_init(void) {
    enum retro_pixel_format fmt = RETRO_PIXEL_FORMAT_RGB565;
    assert(env(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &fmt));
}
bool retro_load_game(const struct retro_game_info *game) {
    (void)game;
    struct retro_variable m = {"mgba_gb_model", NULL}, b = {"mgba_sgb_borders", NULL};
    assert(env(RETRO_ENVIRONMENT_GET_VARIABLE, &m) && !strcmp(m.value, "Game Boy"));
    assert(env(RETRO_ENVIRONMENT_GET_VARIABLE, &b) && !strcmp(b.value, "OFF"));
    return true;
}
void retro_unload_game(void) {}
void retro_deinit(void) {}
void retro_reset(void) {}
void retro_run(void) {
    ++runs;
    switch (mode) {
    case 1: show(NULL, 160, 144, 0); return;
    case 2: return;
    case 3: show(raster, 160, 144, 319); return;
    case 4: show(raster, 160, 144, 513); return;
    case 5: show(raster, 159, 144, 512); return;
    case 6: show(RETRO_HW_FRAME_BUFFER_VALID, 160, 144, 512); return;
    case 7: show(raster, 160, 144, 512); break;
    case 8: send(raw, 4); send(raw, 1); break;
    case 9: send(NULL, 1); break;
    case 10: {
        enum retro_pixel_format invalid = (enum retro_pixel_format)77;
        assert(!env(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &invalid));
        break;
    }
    case 11:
        info.timing.fps = NAN;
        assert(!env(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &info));
        break;
    }
    show(raster, 160, 144, 512);
    send(raw, 4);
}
static int start(void) { return gb_open(rom, sizeof rom, DMG); }
static int step(void) { return gb_step(0, dst, sizeof dst, pcm, sizeof pcm); }
int main(void) {
    const struct retro_system_av_info valid = {{160, 144, 256, 224, 10.f / 9.f},
                                               {4194304.0 / 70224, 131072}};
    info = valid; model = CGB; assert(start() == -14); model = DMG;
    info = valid; info.geometry.base_width++; assert(start() == -3);
    info = valid; info.geometry.base_height--; assert(start() == -3);
    info = valid; info.geometry.max_height--; assert(start() == -3);
    info = valid; info.geometry.aspect_ratio = INFINITY; assert(start() == -4);
    info = valid; info.geometry.aspect_ratio *= 1.00011; assert(start() == -4);
    info = valid; info.timing.fps *= 0.99989; assert(start() == -5);
    info = valid; info.timing.fps = NAN; assert(start() == -5);
    info = valid; info.timing.sample_rate--; assert(start() == -6);
    assert(!runs && !saves);
    info = valid; info.timing.fps *= 1.00009; info.geometry.aspect_ratio *= 0.99991;
    assert(start() == 1);
    assert(gb_step(0, dst, sizeof dst - 4, pcm, sizeof pcm) == -8);
    assert(gb_step(0, dst, sizeof dst, pcm, sizeof pcm - 2) == -10);
    assert(!runs && !gb_save(state, sizeof state));
    raster[143][159] = 0xf800;
    assert(step() == 4 && dst[160 * 144 - 1] == 0xffff0000u);
    mode = 1; memset(dst, 0, sizeof dst);
    assert(step() == 0 && gb_frame_status() == 2 && dst[160 * 144 - 1] == 0xffff0000u);
    mode = 0; prefix = 2;
    assert(gb_reset_audio() && step() == 2 && pcm[0] == 5 && pcm[1] == 4);
    assert(gb_reset() && gb_frame_status() == 0);
    mode = 1; assert(step() == -9);
    gb_close();
    const int failures[] = {0, 9, 11, 8, 8, 3, 8, 7, 10, 7, 7, 5};
    for (mode = 1; mode < 12; ++mode) {
        info = valid;
        assert(start() == 1);
        dst[0] = 111; pcm[0] = 222;
        assert(step() == -failures[mode]);
        assert(dst[0] == 111 && pcm[0] == 222 && gb_frame_status() == -1);
        assert(!gb_save(state, sizeof state) && !saves);
        gb_close();
    }
    info = valid;
    ram = area + GUARD; capacity = BANK; length = BANK - 1; controller = 1; tail = ram + BANK;
    assert(start() == -MEMORY);
    ++length; --tail;
    assert(start() == -MEMORY);
    ++tail;
    memset(area, 0x5a, sizeof area);
    memset(bytes, 0xff, sizeof bytes);
    assert(start() == 1);
    assert(gb_write_ram(3, bytes, BANK) == -MEMORY);
    assert(gb_write_ram(1, bytes, BANK + RTC) == -MEMORY);
    assert(gb_read_ram(1, bytes, BANK - 1) == -MEMORY);
    assert(gb_write_ram(1, bytes, BANK) == 1);
    assert(gb_write_ram(1, bytes, BANK) == -BUSY);
    assert(!memcmp(ram, bytes, BANK));
    gb_close();
    for (drift = 0; drift <= 4; ++drift) {
        ram = area + GUARD; capacity = length = BANK; controller = 1;
        assert(start() == 1);
        memset(ram, 0x55, BANK);
        assert(gb_restore(state, sizeof state, 1, bytes, BANK, (uint8_t *)dst, sizeof dst)
               == (drift ? -MEMORY : 1));
        for (unsigned i = 0; i < sizeof area; ++i)
            assert(area[i] == (i < GUARD || i >= GUARD + BANK ? 0x5a : drift ? 0x55 : 0xff));
        gb_close();
    }
    return 0;
}
`})
  execFileSync(binary)
  assert.deepEqual(snapshot(), [])
})
