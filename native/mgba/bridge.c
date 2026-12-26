/* Single-session, software-video frontend for the mGBA libretro core. */
#include <limits.h>
#include <stdint.h>
#include <stdatomic.h>
#include <string.h>
#include "libretro.h"
#include "sound.h"
#include "build-info.h"
#include "native/frame.h"

_Static_assert(RGB1555 == (int)RETRO_PIXEL_FORMAT_0RGB1555 &&
               RGB565 == (int)RETRO_PIXEL_FORMAT_RGB565 &&
               XRGB8888 == (int)RETRO_PIXEL_FORMAT_XRGB8888, "Unexpected libretro pixel formats");

extern const uint32_t GBASavestateVersion;
extern int tames_ram_type(void);
extern int tames_clock(int64_t pair[2], int restore);
extern void tames_civil_time(int64_t milliseconds);
extern void tames_reset_audio(int hardware_reset);

int gba_build(uint8_t *dst, unsigned capacity) {
    static const char info[] = TAMES_BUILD_JSON;
    if (GBASavestateVersion != TAMES_STATE_VERSION || !dst || capacity < sizeof(info)) return 0;
    memcpy(dst, info, sizeof(info));
    return (int)sizeof(info) - 1;
}

enum { WIDTH = 240, HEIGHT = 160 };
static bool loaded, have_frame;
static bool may_seed, may_restore, may_set_clock;
static atomic_bool claimed;
static int16_t *capture;
static size_t room, written;
static bool overflow;
static unsigned keys;
static unsigned legacy_speed = 1;
static double fps, sample_rate;
static enum software_format format;
static uint32_t frame[HEIGHT * WIDTH];
static bool fresh, invalid_frame;

static bool environment(unsigned cmd, void *data) {
    switch (cmd) {
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
        return data && accept_format(&format, *(const enum retro_pixel_format *)data);
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
        *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        return true;
    default:
        return false; /* Core defaults, no system directory or external BIOS. */
    }
}

static void video(const void *data, unsigned width, unsigned height, size_t pitch) {
    // NULL repeats the last successful callback. There is no picture until
    // the first real callback or an explicitly restored frame.
    if (!data) return;
    if (width != WIDTH || height != HEIGHT || data == RETRO_HW_FRAME_BUFFER_VALID ||
        !copy_software_frame(frame, WIDTH * HEIGHT, data, SIZE_MAX, format, width, height, pitch)) {
        invalid_frame = true;
        return;
    }
    fresh = have_frame = true;
}

int gba_frame_status(void) {
    if (!loaded || invalid_frame) return -1;
    return !have_frame ? 0 : fresh ? 1 : 2;
}

int gba_seed_frame(const uint8_t *src, unsigned length) {
    if (!loaded || !src || length != sizeof(frame)) return 0;
    memcpy(frame, src, length);
    for (size_t i = 0; i < WIDTH * HEIGHT; ++i) frame[i] |= 0xff000000u;
    fresh = invalid_frame = false;
    have_frame = true;
    return 1;
}

static size_t batch(const int16_t *samples, size_t count) {
    if (capture) {
        if (count > room - written) overflow = true;
        else if (count) {
            memcpy(capture + 2 * written, samples, count * 2 * sizeof(int16_t));
            written += count;
        }
    } else {
        // Only the legacy run API drives the device here. The step API
        // hands signed stereo to the host, which selects its own output.
        sound_write(samples, count);
    }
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
    sound_close();
    retro_unload_game();
    retro_deinit();
    loaded = have_frame = false;
    keys = 0;
    legacy_speed = 1;
    fps = sample_rate = 0;
    atomic_store(&claimed, false);
}

int gba_open(const uint8_t *rom, unsigned len) {
    if (!rom || !len || retro_api_version() != RETRO_API_VERSION) return 0;
    // Even a second JS module or worker can map this same library.
    // Only a successful open owns the matching close.
    if (atomic_exchange(&claimed, true)) return -1;
    format = RGB1555;
    have_frame = fresh = invalid_frame = false;
    retro_set_environment(environment);
    retro_set_video_refresh(video);
    retro_set_audio_sample(audio);
    retro_set_audio_sample_batch(batch);
    retro_set_input_poll(poll_input);
    retro_set_input_state(input);
    retro_init();
    struct retro_game_info game = { .data = rom, .size = len };
    if (!retro_load_game(&game)) {
        retro_deinit();
        atomic_store(&claimed, false);
        return 0;
    }
    loaded = true;
    may_seed = may_restore = true;
    may_set_clock = false;
    struct retro_system_av_info av = {0};
    retro_get_system_av_info(&av);
    if (av.geometry.base_width != WIDTH || av.geometry.base_height != HEIGHT) {
        gba_close();
        return 0;
    }
    fps = av.timing.fps;
    sample_rate = av.timing.sample_rate;
    tames_reset_audio(1);
    return 1;
}

double gba_fps(void) { return fps; }
double gba_sample_rate(void) { return sample_rate; }
void gba_reset_audio(void) {
    if (!loaded) return;
    sound_close();
    tames_reset_audio(0);
}
void gba_reset(void) {
    if (!loaded) return;
    may_seed = may_restore = may_set_clock = false;
    int64_t clock[2];
    int rtc = tames_clock(clock, 0);
    keys = 0;
    have_frame = false;
    sound_close();
    retro_reset();
    tames_reset_audio(1);
    if (rtc == 1) tames_clock(clock, 1);
}
int gba_volume(unsigned percent) {
    if (!loaded || percent > 100) return -1;
    tames_reset_audio(0);
    return sound_set(sample_rate, percent);
}

void gba_run(unsigned count, unsigned buttons, uint32_t *out, unsigned speed) {
    if (!loaded) return;
    may_seed = may_restore = may_set_clock = false;
    keys = buttons;
    if (!capture) {
        if (legacy_speed != speed) tames_reset_audio(0);
        legacy_speed = speed;
        sound_speed(speed);
    }
    invalid_frame = false;
    for (unsigned i = 0; i < count; ++i) {
        fresh = false;
        retro_run();
    }
    // The original v1 player and its on-disk pictures use 0x00RRGGBB.
    if (out && have_frame)
        for (size_t i = 0; i < WIDTH * HEIGHT; ++i) out[i] = frame[i] & 0xffffffu;
}

int gba_step(unsigned buttons, uint32_t *out, int16_t *samples, unsigned capacity) {
    if (!loaded || !out || !samples || !capacity) return -1;
    room = capacity;
    written = 0;
    overflow = false;
    capture = samples;
    gba_run(1, buttons, NULL, 1);
    if (have_frame && !invalid_frame) memcpy(out, frame, sizeof frame);
    capture = NULL;
    return overflow || written > INT_MAX ? -1 : (int)written;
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
    if (!retro_unserialize(src, len)) return 0;
    gba_reset_audio();
    may_set_clock = true;
    have_frame = false;
    return 1;
}

// RTC1 contains two signed little-endian seconds fields. The first is
// subtracted by mGBA at its next hardware latch, never on our restore path.
_Static_assert(__BYTE_ORDER__ == __ORDER_LITTLE_ENDIAN__, "RTC1 requires a little-endian bridge");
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
    // The pinned libretro frontend allocates a fresh fixed-capacity mapping
    // per open. Erase the entire mapping, including any unexposed bank.
    enum { capacity = 128 * 1024 };
    if (!loaded || !may_seed || (len && !src) || len > capacity || len > gba_ram_size()) return 0;
    void *ram = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!ram) return 0;
    may_seed = false;
    memset(ram, 0xff, capacity);
    if (len) memcpy(ram, src, len);
    return 1;
}
