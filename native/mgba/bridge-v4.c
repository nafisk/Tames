/* Single-session, software-video ABI 4 candidate frontend for the mGBA libretro core. */
#include <limits.h>
#include <math.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>
#include <string.h>
#include "libretro.h"
#include "build-info.h"
#include "frame.h"

_Static_assert(RGB1555 == (int)RETRO_PIXEL_FORMAT_0RGB1555 &&
               RGB565 == (int)RETRO_PIXEL_FORMAT_RGB565 &&
               XRGB8888 == (int)RETRO_PIXEL_FORMAT_XRGB8888, "Unexpected libretro pixel formats");
_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "RTC1 requires a little-endian bridge");

extern const uint32_t GBASavestateVersion;
extern int tames_ram_type(void);
extern int tames_prepare_seed(int type, unsigned length);
extern int tames_clock(int64_t pair[2], int restore);
extern void tames_civil_time(int64_t milliseconds);
extern void tames_reset_audio(int hardware_reset);

enum { WIDTH = 240, HEIGHT = 160 };
static const double EXPECTED_ASPECT = 3.0 / 2.0;
static const double EXPECTED_FPS = 16777216.0 / 280896.0;
static const double EXPECTED_SAMPLE_RATE = 65536.0;
static const double AV_TOLERANCE = 0.0001;

enum gba_error {
    GBA_ERR_NONE = 0,
    GBA_ERR_BUSY = 1,
    GBA_ERR_LOAD = 2,
    GBA_ERR_GEOMETRY = 3,
    GBA_ERR_ASPECT = 4,
    GBA_ERR_FPS = 5,
    GBA_ERR_SAMPLE_RATE = 6,
    GBA_ERR_CALLBACK = 7,
    GBA_ERR_FRAME = 8,
    GBA_ERR_FIRST_REPEAT = 9,
    GBA_ERR_AUDIO_OVERFLOW = 10,
    GBA_ERR_NO_FRAME = 11,
    GBA_ERR_MEMORY = 12,
    GBA_ERR_CLOCK = 13
};

int gba_build(uint8_t *dst, unsigned capacity) {
    static const char info[] = TAMES_BUILD_JSON;
    if (GBASavestateVersion != TAMES_STATE_VERSION || !dst || capacity < sizeof(info)) return 0;
    memcpy(dst, info, sizeof(info));
    return (int)sizeof(info) - 1;
}

static bool loaded, have_frame, fresh, invalid_frame, in_step;
static bool may_seed, may_restore, may_set_clock;
static atomic_bool claimed;
// Only publish a frame and its stereo samples after every callback succeeds.
static int16_t capture[4096 * 2];
static size_t room, written;
static unsigned video_calls;
static unsigned keys;
static unsigned av_width, av_height;
static double av_aspect, av_fps, av_sample_rate;
static enum software_format format;
static enum gba_error step_error, last_error;
static uint32_t frames[2][HEIGHT * WIDTH];
static unsigned current;

static void fail_step(enum gba_error err) {
    if (step_error == GBA_ERR_NONE) step_error = err;
}

static void reset_state(void) {
    loaded = have_frame = fresh = invalid_frame = in_step = false;
    may_seed = may_restore = may_set_clock = false;
    room = written = 0;
    video_calls = 0;
    keys = 0;
    av_width = av_height = 0;
    av_aspect = av_fps = av_sample_rate = 0.0;
    format = RGB1555;
    step_error = last_error = GBA_ERR_NONE;
}

static enum gba_error validate_geometry(const struct retro_game_geometry *geo, bool check_max) {
    if (!geo) return GBA_ERR_CALLBACK;
    if (geo->base_width != WIDTH || geo->base_height != HEIGHT) return GBA_ERR_GEOMETRY;
    if (check_max && (geo->max_width != WIDTH || geo->max_height != HEIGHT)) return GBA_ERR_GEOMETRY;
    const double aspect = (double)geo->aspect_ratio;
    if (!isfinite(aspect) || aspect <= 0.0 ||
        fabs(aspect - EXPECTED_ASPECT) > EXPECTED_ASPECT * AV_TOLERANCE)
        return GBA_ERR_ASPECT;
    return GBA_ERR_NONE;
}

static enum gba_error validate_av(const struct retro_system_av_info *av) {
    if (!av) return GBA_ERR_CALLBACK;
    enum gba_error err = validate_geometry(&av->geometry, true);
    if (err != GBA_ERR_NONE) return err;
    if (!isfinite(av->timing.fps) || av->timing.fps <= 0.0 ||
        fabs(av->timing.fps - EXPECTED_FPS) > EXPECTED_FPS * AV_TOLERANCE)
        return GBA_ERR_FPS;
    if (!isfinite(av->timing.sample_rate) || av->timing.sample_rate != EXPECTED_SAMPLE_RATE)
        return GBA_ERR_SAMPLE_RATE;
    return GBA_ERR_NONE;
}

static bool environment(unsigned cmd, void *data) {
    switch (cmd) {
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
        if (!data || !accept_format(&format, (int)*(const enum retro_pixel_format *)data)) {
            fail_step(GBA_ERR_CALLBACK);
            return false;
        }
        return true;
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
        if (!data) {
            fail_step(GBA_ERR_CALLBACK);
            return false;
        }
        *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        return true;
    case RETRO_ENVIRONMENT_SET_ROTATION:
        if (!data || *(const unsigned *)data != 0u) {
            fail_step(GBA_ERR_CALLBACK);
            return false;
        }
        return true;
    case RETRO_ENVIRONMENT_SET_HW_RENDER:
    case RETRO_ENVIRONMENT_SET_HW_RENDER_CONTEXT_NEGOTIATION_INTERFACE:
        fail_step(GBA_ERR_CALLBACK);
        return false;
    case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO: {
        enum gba_error err = validate_av((const struct retro_system_av_info *)data);
        if (err != GBA_ERR_NONE) {
            fail_step(err);
            return false;
        }
        const struct retro_system_av_info *av = (const struct retro_system_av_info *)data;
        av_width = av->geometry.base_width;
        av_height = av->geometry.base_height;
        av_aspect = (double)av->geometry.aspect_ratio;
        av_fps = av->timing.fps;
        av_sample_rate = av->timing.sample_rate;
        return true;
    }
    case RETRO_ENVIRONMENT_SET_GEOMETRY: {
        enum gba_error err = validate_geometry((const struct retro_game_geometry *)data, false);
        if (err != GBA_ERR_NONE) {
            fail_step(err);
            return false;
        }
        const struct retro_game_geometry *geo = (const struct retro_game_geometry *)data;
        av_width = geo->base_width;
        av_height = geo->base_height;
        av_aspect = (double)geo->aspect_ratio;
        return true;
    }
    default:
        return false; /* Core defaults, no system directory or external BIOS. */
    }
}

static void video(const void *data, unsigned width, unsigned height, size_t pitch) {
    if (!in_step) {
        fail_step(GBA_ERR_CALLBACK);
        return;
    }
    if (step_error != GBA_ERR_NONE) return;
    ++video_calls;
    if (video_calls > 1u) {
        fail_step(GBA_ERR_CALLBACK);
        return;
    }
    // NULL repeats are valid only after a prior full picture or seeded frame.
    if (!data) {
        if (!have_frame) {
            fail_step(GBA_ERR_FIRST_REPEAT);
            return;
        }
        if (width != av_width || height != av_height) {
            fail_step(GBA_ERR_GEOMETRY);
            return;
        }
        return;
    }
    if (data == RETRO_HW_FRAME_BUFFER_VALID) {
        fail_step(GBA_ERR_FRAME);
        return;
    }
    if (width != av_width || height != av_height) {
        fail_step(GBA_ERR_GEOMETRY);
        return;
    }
    if (!copy_software_frame(frames[1 - current], WIDTH * HEIGHT, data, SIZE_MAX, format, width, height, pitch)) {
        fail_step(GBA_ERR_FRAME);
        return;
    }
    fresh = true;
}

int gba_frame_status(void) {
    if (!loaded || invalid_frame) return -1;
    return !have_frame ? 0 : fresh ? 1 : 2;
}

int gba_seed_frame(const uint8_t *src, unsigned length) {
    if (!loaded || !src || length != sizeof frames[0]) {
        if (loaded) last_error = GBA_ERR_FRAME;
        return 0;
    }
    memcpy(frames[current], src, length);
    for (size_t i = 0; i < WIDTH * HEIGHT; ++i) frames[current][i] |= 0xff000000u;
    fresh = invalid_frame = false;
    have_frame = true;
    last_error = GBA_ERR_NONE;
    return 1;
}

static size_t batch(const int16_t *samples, size_t count) {
    if (!in_step) {
        fail_step(GBA_ERR_CALLBACK);
        return 0;
    }
    if (step_error != GBA_ERR_NONE) return 0;
    if (!count) return 0;
    if (!samples) {
        fail_step(GBA_ERR_CALLBACK);
        return 0;
    }
    if (count > room - written) {
        fail_step(GBA_ERR_AUDIO_OVERFLOW);
        return 0;
    }
    memcpy(capture + 2 * written, samples, count * 2 * sizeof(int16_t));
    written += count;
    return count;
}

static void audio(int16_t left, int16_t right) {
    const int16_t pair[] = {left, right};
    batch(pair, 1);
}

static void poll_input(void) {}

static int16_t input(unsigned port, unsigned device, unsigned index, unsigned id) {
    if (port || index || device != RETRO_DEVICE_JOYPAD) return 0;
    if (id == RETRO_DEVICE_ID_JOYPAD_MASK) return (int16_t)keys;
    return id < 16 ? (int16_t)((keys >> id) & 1u) : 0;
}

void gba_close(void) {
    if (!loaded) return;
    retro_unload_game();
    retro_deinit();
    reset_state();
    atomic_store(&claimed, false);
}

int gba_open(const uint8_t *rom, unsigned len) {
    if (!rom || !len || retro_api_version() != RETRO_API_VERSION) {
        if (!atomic_load(&claimed)) last_error = GBA_ERR_LOAD;
        return -GBA_ERR_LOAD;
    }
    // Even a second JS module or worker can map this same library.
    // Only a successful open owns the matching close.
    if (atomic_exchange(&claimed, true)) return -GBA_ERR_BUSY;
    reset_state();
    retro_set_environment(environment);
    retro_set_video_refresh(video);
    retro_set_audio_sample(audio);
    retro_set_audio_sample_batch(batch);
    retro_set_input_poll(poll_input);
    retro_set_input_state(input);
    retro_init();
    if (step_error != GBA_ERR_NONE) {
        enum gba_error err = step_error;
        retro_deinit();
        reset_state();
        last_error = err;
        atomic_store(&claimed, false);
        return -(int)err;
    }
    struct retro_game_info game = { .data = rom, .size = len };
    if (!retro_load_game(&game)) {
        enum gba_error err = step_error != GBA_ERR_NONE ? step_error : GBA_ERR_LOAD;
        retro_deinit();
        reset_state();
        last_error = err;
        atomic_store(&claimed, false);
        return -(int)err;
    }
    struct retro_system_av_info av = {0};
    retro_get_system_av_info(&av);
    enum gba_error err = step_error != GBA_ERR_NONE ? step_error : validate_av(&av);
    if (err != GBA_ERR_NONE) {
        retro_unload_game();
        retro_deinit();
        reset_state();
        last_error = err;
        atomic_store(&claimed, false);
        return -(int)err;
    }
    av_width = av.geometry.base_width;
    av_height = av.geometry.base_height;
    av_aspect = (double)av.geometry.aspect_ratio;
    av_fps = av.timing.fps;
    av_sample_rate = av.timing.sample_rate;
    loaded = true;
    may_seed = may_restore = true;
    may_set_clock = false;
    last_error = GBA_ERR_NONE;
    tames_reset_audio(1);
    return 1;
}

unsigned gba_width(void) { return loaded ? av_width : 0u; }
unsigned gba_height(void) { return loaded ? av_height : 0u; }
double gba_aspect(void) { return loaded ? av_aspect : 0.0; }
double gba_fps(void) { return loaded ? av_fps : 0.0; }
double gba_sample_rate(void) { return loaded ? av_sample_rate : 0.0; }
int gba_last_error(void) { return (int)last_error; }

void gba_reset_audio(void) {
    if (!loaded) return;
    tames_reset_audio(0);
}

void gba_reset(void) {
    if (!loaded) return;
    may_seed = may_restore = may_set_clock = false;
    int64_t clock[2];
    int rtc = tames_clock(clock, 0);
    keys = 0;
    have_frame = fresh = invalid_frame = false;
    last_error = GBA_ERR_NONE;
    retro_reset();
    tames_reset_audio(1);
    if (rtc == 1) tames_clock(clock, 1);
}

int gba_step(unsigned buttons, uint32_t *out, unsigned out_bytes,
             int16_t *samples, unsigned sample_bytes) {
    if (!loaded) return -GBA_ERR_LOAD;
    if (!out || out_bytes != sizeof frames[0]) {
        last_error = GBA_ERR_FRAME;
        return -GBA_ERR_FRAME;
    }
    if (!samples || !sample_bytes || sample_bytes > sizeof capture || (sample_bytes % (2u * sizeof(int16_t))) != 0u) {
        last_error = GBA_ERR_AUDIO_OVERFLOW;
        return -GBA_ERR_AUDIO_OVERFLOW;
    }
    may_seed = may_restore = may_set_clock = false;
    keys = buttons;
    room = sample_bytes / (2u * sizeof(int16_t));
    written = 0;
    video_calls = 0;
    step_error = GBA_ERR_NONE;
    fresh = false;
    invalid_frame = false;
    in_step = true;
    retro_run();
    in_step = false;
    room = 0;
    if (step_error == GBA_ERR_NONE && video_calls == 0u) step_error = GBA_ERR_NO_FRAME;
    if (step_error != GBA_ERR_NONE) {
        last_error = step_error;
        invalid_frame = true;
        return -(int)step_error;
    }
    last_error = GBA_ERR_NONE;
    if (fresh) {
        current = 1 - current;
        have_frame = true;
    }
    memcpy(out, frames[current], sizeof frames[0]);
    memcpy(samples, capture, written * 2 * sizeof(int16_t));
    return (int)written;
}

unsigned gba_state_size(void) {
    size_t n = loaded ? retro_serialize_size() : 0;
    return n <= UINT_MAX ? (unsigned)n : 0;
}

int gba_save(uint8_t *dst, unsigned len) {
    return loaded && dst && len && retro_serialize(dst, len);
}

int gba_restore(const uint8_t *src, unsigned len) {
    if (!loaded || !may_restore || may_seed || !src || !len) return 0;
    may_restore = false;
    step_error = GBA_ERR_NONE;
    if (!retro_unserialize(src, len) || step_error != GBA_ERR_NONE) return 0;
    gba_reset_audio();
    may_set_clock = true;
    have_frame = fresh = invalid_frame = false;
    return 1;
}

int gba_get_clock(uint8_t *dst, unsigned length) {
    if (!loaded || !dst || length != 20) return -1;
    int64_t pair[2];
    int status = tames_clock(pair, 0);
    if (status == 1) {
        memcpy(dst, "RTC1", 4);
        memcpy(dst + 4, pair, sizeof pair);
    }
    return status;
}

int gba_set_clock(const uint8_t *src, unsigned length) {
    if (!loaded || !may_set_clock || !src || length != 20 || memcmp(src, "RTC1", 4)) return 0;
    may_set_clock = false;
    int64_t pair[2];
    memcpy(pair, src + 4, sizeof pair);
    return tames_clock(pair, 1) == 1;
}

void gba_civil_time(double ms) {
    if (loaded && (ms == -1 || (ms >= 0 && ms <= 8640000000000000.0)))
        tames_civil_time((int64_t)ms);
}

int gba_ram_type(void) {
    return loaded ? tames_ram_type() : -2;
}

unsigned gba_ram_size(void) {
    size_t n = loaded ? retro_get_memory_size(RETRO_MEMORY_SAVE_RAM) : 0;
    return n <= UINT_MAX ? (unsigned)n : 0;
}

int gba_read_ram(uint8_t *dst, unsigned len) {
    if (!dst || !len || len != gba_ram_size()) return 0;
    const void *ram = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!ram) return 0;
    memcpy(dst, ram, len);
    return 1;
}

int gba_write_ram(const uint8_t *src, unsigned len) {
    enum { capacity = 128 * 1024 };
    if (!loaded || !may_seed || (len && !src) || len > capacity || len > gba_ram_size()) return 0;
    void *ram = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!ram) return 0;
    may_seed = false;
    memset(ram, 0xff, capacity);
    if (len) memcpy(ram, src, len);
    return 1;
}

// Cold boot only. Never deserialize the source CPU, frame or RTC override.
// Reading the hardware clock completes deferred setup without running a frame.
int gba_seed_cartridge(int type, const uint8_t *ram, unsigned len,
                       const uint8_t *clock, unsigned clock_len) {
    static const unsigned bytes[] = {0, 32768, 65536, 131072, 8192, 512};
    if (!loaded || !may_seed || have_frame || in_step) return 0;
    may_seed = may_restore = may_set_clock = false;
    if (!ram || type < 1 || type > 5 || len != bytes[type]) return -GBA_ERR_MEMORY;
    int64_t pair[2];
    int rtc = tames_clock(pair, 0);
    if (rtc < 0 || (rtc == 0 && clock_len)) return -GBA_ERR_CLOCK;
    if (rtc) {
        if (!clock || clock_len != 20 || memcmp(clock, "RTC1", 4)) return -GBA_ERR_CLOCK;
        memcpy(pair, clock + 4, sizeof pair);
        for (unsigned i = 0; i < 2; ++i)
            if (pair[i] < -8640000000000LL || pair[i] > 8640000000000LL) return -GBA_ERR_CLOCK;
    }
    if (!tames_prepare_seed(type, len) || gba_ram_type() != type || gba_ram_size() != len)
        return -GBA_ERR_MEMORY;
    void *dst = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!dst) return -GBA_ERR_MEMORY;
    memcpy(dst, ram, len);
    if (rtc && tames_clock(pair, 1) != 1) return -GBA_ERR_CLOCK;
    return step_error == GBA_ERR_NONE ? 1 : -(int)step_error;
}
