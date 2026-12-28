/* Single-session frontend for the pinned GB-only libretro image. */
#include <math.h>
#include <stdatomic.h>
#include <stdint.h>
#include <string.h>
#include "build-info.h"
#include "frame.h"
#include "libretro.h"

_Static_assert(RGB1555 == (int)RETRO_PIXEL_FORMAT_0RGB1555 &&
               RGB565 == (int)RETRO_PIXEL_FORMAT_RGB565 &&
               XRGB8888 == (int)RETRO_PIXEL_FORMAT_XRGB8888, "Unexpected libretro pixel formats");
_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "Expected little-endian pixels");

extern const uint32_t GBSavestateMagic, GBSavestateVersion;
extern int tames_gb_models(void);
extern int tames_gb_model(void);
extern int tames_gb_reset_audio(int hardware);
extern int tames_gb_map(uint8_t **ram, size_t *size);
extern int tames_gb_clock_init(void);
extern int tames_gb_clock(uint8_t *, unsigned, int);
extern int tames_gb_state(void *bytes, unsigned len, int restore);

enum { DMG = 0, CGB = 0x80, WIDTH = 160, HEIGHT = 144, STATE_BYTES = 0x11800 };
// Keep shared error numbers aligned with candidateErrors.
enum error {
    OK, BUSY, LOAD, GEOMETRY, ASPECT, FPS, SAMPLE_RATE, CALLBACK, FRAME, FIRST_REPEAT,
    AUDIO_OVERFLOW, NO_FRAME, MEMORY, CLOCK, MODEL
};

// Check the linked core without loading a cartridge or opening a device.
int gb_build(uint8_t *dst, unsigned capacity) {
    static const char report[] = TAMES_BUILD_JSON;
    if (!dst || capacity < sizeof report || retro_api_version() != RETRO_API_VERSION ||
        GBSavestateMagic != 0x00400000u || GBSavestateVersion != TAMES_STATE_VERSION ||
        !tames_gb_models()) return 0;
    struct retro_system_info info = {0};
    retro_get_system_info(&info);
    if (!info.valid_extensions || strcmp(info.valid_extensions, "gb|gbc")) return 0;
    memcpy(dst, report, sizeof report);
    return (int)sizeof report - 1;
}

static atomic_bool claimed;
static struct {
    bool loaded, in_step, cold, model_set, borders_off, format_set;
    int model, picture, controller;
    uint8_t *ram;
    size_t ram_bytes;
    enum error error;
    enum software_format format;
    struct retro_system_av_info av;
    unsigned keys, calls;
    size_t skip, written, room;
} session;
static uint32_t picture[WIDTH * HEIGHT];
static int16_t stereo[4096 * 2];

static bool fail(enum error error) {
    if (session.error == OK) session.error = error;
    return false;
}

static bool near(double actual, double expected) {
    return isfinite(actual) && fabs(actual - expected) <= expected * 0.0001;
}

static bool geometry(const struct retro_game_geometry *g) {
    if (!g) return fail(CALLBACK);
    if (g->base_width != WIDTH || g->base_height != HEIGHT) return fail(GEOMETRY);
    if (!near(g->aspect_ratio, 10.0 / 9.0)) return fail(ASPECT);
    session.av.geometry = *g;
    return true;
}

static bool accept_av(const struct retro_system_av_info *av) {
    if (!av) return fail(CALLBACK);
    if (!geometry(&av->geometry)) return false;
    // mGBA reserves the SGB raster even with the border disabled.
    if (av->geometry.max_width != 256 || av->geometry.max_height != 224) return fail(GEOMETRY);
    if (!near(av->timing.fps, 4194304.0 / 70224.0)) return fail(FPS);
    if (av->timing.sample_rate != 131072.0) return fail(SAMPLE_RATE);
    session.av.timing = av->timing;
    return true;
}

static bool environment(unsigned cmd, void *data) {
    switch (cmd) {
    case RETRO_ENVIRONMENT_GET_VARIABLE: {
        struct retro_variable *var = data;
        if (!var || !var->key) return fail(CALLBACK);
        if (!strcmp(var->key, "mgba_gb_model")) {
            var->value = session.model == DMG ? "Game Boy" : "Game Boy Color";
            session.model_set = true;
        } else if (!strcmp(var->key, "mgba_sgb_borders")) {
            var->value = "OFF";
            session.borders_off = true;
        } else if (!strcmp(var->key, "mgba_use_bios")) {
            var->value = "OFF";
        } else {
            var->value = NULL;
            return false;
        }
        return true;
    }
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
        if (!data || !accept_format(&session.format, *(const enum retro_pixel_format *)data))
            return fail(CALLBACK);
        session.format_set = true;
        return true;
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
        if (!data) return fail(CALLBACK);
        *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        return true;
    case RETRO_ENVIRONMENT_SET_ROTATION:
        return (data && *(const unsigned *)data == 0) || fail(CALLBACK);
    case RETRO_ENVIRONMENT_SET_HW_RENDER:
    case RETRO_ENVIRONMENT_SET_HW_RENDER_CONTEXT_NEGOTIATION_INTERFACE:
        return fail(CALLBACK);
    case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO:
        return accept_av(data);
    case RETRO_ENVIRONMENT_SET_GEOMETRY:
        return geometry(data);
    default:
        return false;
    }
}

static void video(const void *data, unsigned width, unsigned height, size_t pitch) {
    if (!session.in_step || ++session.calls != 1) { fail(CALLBACK); return; }
    if (session.error) return;
    if (width != WIDTH || height != HEIGHT) { fail(GEOMETRY); return; }
    if (!data) {
        if (!session.picture) fail(FIRST_REPEAT);
        else session.picture = 2;
        return;
    }
    const size_t stride = 256u * (session.format == XRGB8888 ? 4u : 2u);
    if (pitch > stride || !copy_software_frame(picture, WIDTH * HEIGHT, data, stride * HEIGHT,
                                               session.format, width, height, pitch)) {
        fail(FRAME);
        return;
    }
    session.picture = 1;
}

static size_t batch(const int16_t *samples, size_t count) {
    if (!session.in_step || (count && !samples)) { fail(CALLBACK); return 0; }
    if (session.error || !count) return 0;
    // A transport reset drops the prefix of the next hardware block without
    // changing the emulated sound registers or their timing.
    const size_t skip = count < session.skip ? count : session.skip;
    const size_t frames = count - skip;
    if (frames > session.room - session.written) { fail(AUDIO_OVERFLOW); return 0; }
    memcpy(stereo + session.written * 2, samples + skip * 2, frames * 2 * sizeof *samples);
    session.skip -= skip;
    session.written += frames;
    return count;
}

static void audio(int16_t left, int16_t right) {
    const int16_t pair[] = {left, right};
    batch(pair, 1);
}

static void poll(void) {}

static int16_t input(unsigned port, unsigned device, unsigned index, unsigned id) {
    if (port || index || device != RETRO_DEVICE_JOYPAD) return 0;
    if (id == RETRO_DEVICE_ID_JOYPAD_MASK) return (int16_t)session.keys;
    return id < 16 ? (int16_t)((session.keys >> id) & 1u) : 0;
}

int gb_model(void) { return session.loaded ? tames_gb_model() : -1; }
unsigned gb_width(void) { return session.av.geometry.base_width; }
unsigned gb_height(void) { return session.av.geometry.base_height; }
double gb_aspect(void) { return session.av.geometry.aspect_ratio; }
double gb_fps(void) { return session.av.timing.fps; }
double gb_sample_rate(void) { return session.av.timing.sample_rate; }
int gb_frame_status(void) { return session.loaded && !session.error ? session.picture : -1; }

static int reset_audio(int hardware) {
    if (!session.loaded || session.error) return 0;
    int skip = tames_gb_reset_audio(hardware);
    if (skip < 0 || skip >= 32) return fail(CALLBACK);
    session.skip = (size_t)skip;
    return 1;
}

int gb_reset_audio(void) { return reset_audio(0); }

// Pin the allocation at power-on. A new bank window is legal, a changed
// controller, base address or capacity invalidates the session.
static bool mapped(void) {
    if (!session.loaded || session.error || session.in_step) return false;
    uint8_t *ram;
    size_t size;
    if (tames_gb_map(&ram, &size) != session.controller ||
        ram != session.ram || size != session.ram_bytes ||
        ram != retro_get_memory_data(RETRO_MEMORY_SAVE_RAM) ||
        size != retro_get_memory_size(RETRO_MEMORY_SAVE_RAM)) return fail(MEMORY);
    const size_t tail = retro_get_memory_size(RETRO_MEMORY_RTC);
    if (size && tail) {
        const uintptr_t base = (uintptr_t)ram, rtc = (uintptr_t)retro_get_memory_data(RETRO_MEMORY_RTC);
        if (!rtc || (rtc >= base ? rtc - base < size : base - rtc < tail)) return fail(MEMORY);
    }
    return true;
}

int gb_ram_controller(void) { return mapped() ? session.controller : -1; }
unsigned gb_ram_size(void) { return mapped() ? (unsigned)session.ram_bytes : 0; }

int gb_read_ram(int controller, uint8_t *dst, unsigned length) {
    if (!mapped() || controller != session.controller || length != session.ram_bytes ||
        (length && !dst)) return -MEMORY;
    if (length) memcpy(dst, session.ram, length);
    return 1;
}

int gb_write_ram(int controller, const uint8_t *src, unsigned length) {
    if (!session.cold) return -BUSY;
    if (!mapped() || controller != session.controller || length != session.ram_bytes ||
        (length && !src)) return -MEMORY;
    session.cold = false;
    if (length) memcpy(session.ram, src, length);
    return 1;
}

static bool ready(int hardware) {
    if (!session.format_set) return fail(CALLBACK);
    if (!session.model_set || !session.borders_off || gb_model() != session.model) return fail(MODEL);
    struct retro_system_av_info av = {0};
    retro_get_system_av_info(&av);
    if (session.controller < 0) {
        session.controller = tames_gb_map(&session.ram, &session.ram_bytes);
        if (session.controller < 0 || session.ram_bytes > (128u << 10)) return fail(MEMORY);
    }
    return !session.error && accept_av(&av) && mapped() && reset_audio(hardware);
}

int gb_get_clock(uint8_t *dst, unsigned len) {
    if (!mapped()) return -1;
    return tames_gb_clock(dst, len, 0);
}

int gb_set_clock(uint8_t *src, unsigned len) {
    if (!mapped()) return -1;
    return tames_gb_clock(src, len, session.cold ? 1 : 2);
}

static void release(void) {
    if (session.loaded) retro_unload_game();
    retro_deinit();
    memset(&session, 0, sizeof session);
    atomic_store(&claimed, false);
}

void gb_close(void) {
    if (session.loaded) release();
}

int gb_open(const uint8_t *rom, unsigned length, int model) {
    if (!rom || length < 32768 || length > (8u << 20) || retro_api_version() != RETRO_API_VERSION)
        return -LOAD;
    uint8_t checksum = 0;
    for (unsigned i = 0x134; i < 0x14d; ++i) checksum -= rom[i] + 1;
    if (checksum != rom[0x14d] || rom[0x148] > 8 || length != (32768u << rom[0x148])) return -LOAD;
    if ((model != DMG && model != CGB) || (model == DMG && rom[0x143] == 0xc0) ||
        (model == CGB && rom[0x143] != 0x80 && rom[0x143] != 0xc0)) return -MODEL;
    if (atomic_exchange(&claimed, true)) return -BUSY;
    session.model = model;
    session.controller = -1;
    retro_set_environment(environment);
    retro_set_video_refresh(video);
    retro_set_audio_sample(audio);
    retro_set_audio_sample_batch(batch);
    retro_set_input_poll(poll);
    retro_set_input_state(input);
    retro_init();
    const struct retro_game_info game = {.data = rom, .size = length};
    if (!session.error) session.loaded = retro_load_game(&game);
    if (!session.loaded || session.error || !ready(1)) {
        int error = session.error ? session.error : LOAD;
        release();
        return -error;
    }
    if (tames_gb_clock_init() != (rom[0x147] == 0x0f || rom[0x147] == 0x10)) {
        release();
        return -CLOCK;
    }
    session.cold = true;
    return 1;
}

int gb_reset(void) {
    if (!session.loaded || session.error || session.in_step) return 0;
    uint8_t saved[26];
    int present = gb_get_clock(saved, sizeof saved);
    if (present < 0) return fail(CLOCK);
    session.cold = false;
    session.picture = session.keys = 0;
    retro_reset();
    if (!ready(1)) return 0;
    if (tames_gb_clock_init() != present ||
        (present && tames_gb_clock(saved, sizeof saved, 1) != 1)) return fail(CLOCK);
    return 1;
}

int gb_step(unsigned buttons, uint32_t *out, unsigned out_bytes, int16_t *samples, unsigned sample_bytes) {
    if (!session.loaded) return -LOAD;
    if (session.error) return -(int)session.error;
    if (!out || out_bytes != sizeof picture) return -FRAME;
    if (!samples || !sample_bytes || sample_bytes > sizeof stereo || sample_bytes % 4) return -AUDIO_OVERFLOW;
    if (buttons & ~0x1fdu) return -CALLBACK;
    session.cold = false;
    session.keys = buttons;
    session.room = sample_bytes / 4;
    session.written = session.calls = 0;
    session.in_step = true;
    retro_run();
    session.in_step = false;
    if (!session.calls) fail(NO_FRAME);
    if (gb_model() != session.model) fail(MODEL);
    // A failed callback invalidates the entire session, including earlier pictures.
    if (session.error) return -(int)session.error;
    memcpy(out, picture, sizeof picture);
    memcpy(samples, stereo, session.written * 2 * sizeof *samples);
    return (int)session.written;
}

unsigned gb_state_size(void) { return session.loaded ? STATE_BYTES : 0; }

int gb_save(uint8_t *dst, unsigned length) {
    return gb_frame_status() > 0 && mapped() && dst && length == STATE_BYTES &&
           tames_gb_state(dst, length, 0) && !session.error;
}

int gb_restore(uint8_t *state, unsigned length, int controller, const uint8_t *ram, unsigned ram_bytes,
               const uint8_t *frame, unsigned frame_bytes) {
    if (!session.cold) return -BUSY;
    if (!state || length != STATE_BYTES || !frame || frame_bytes != sizeof picture ||
        state[8] != session.model) return -FRAME;
    if (!mapped() || controller != session.controller || ram_bytes != session.ram_bytes ||
        (ram_bytes && !ram)) return -MEMORY;
    session.cold = false;
    if (!tames_gb_state(state, length, 1)) return fail(FRAME);
    // Deserialization may select a different bank. Recheck the complete map
    // before writing any save bytes or publishing the restored picture.
    if (!ready(0)) return -(int)session.error;
    if (ram_bytes) memcpy(session.ram, ram, ram_bytes);
    memcpy(picture, frame, frame_bytes);
    session.picture = 2;
    return 1;
}

int gb_read_frame(uint8_t *dst, unsigned length) {
    if (gb_frame_status() < 1 || !dst || length != sizeof picture) return 0;
    memcpy(dst, picture, length);
    return 1;
}
