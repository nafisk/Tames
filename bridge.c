/* Single-session, software-video frontend for the mGBA libretro core. */
#include <limits.h>
#include <stdint.h>
#include <string.h>
#include "libretro.h"
#include "sound.h"
#include "build-info.h"

extern const uint32_t GBASavestateVersion;

int gba_build(uint8_t *dst, unsigned capacity) {
    static const char info[] = TAMES_BUILD_JSON;
    if (GBASavestateVersion != TAMES_STATE_VERSION || !dst || capacity < sizeof(info)) return 0;
    memcpy(dst, info, sizeof(info));
    return (int)sizeof(info) - 1;
}

enum { WIDTH = 240, HEIGHT = 160 };
static bool loaded, have_frame;
static unsigned keys;
static double fps, sample_rate;
static enum retro_pixel_format format;
static uint32_t frame[HEIGHT][WIDTH];

static bool environment(unsigned cmd, void *data) {
    switch (cmd) {
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
        format = *(const enum retro_pixel_format *)data;
        return format == RETRO_PIXEL_FORMAT_RGB565 ||
               format == RETRO_PIXEL_FORMAT_0RGB1555 ||
               format == RETRO_PIXEL_FORMAT_XRGB8888;
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
        *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        return true;
    default:
        return false; /* Core defaults, no system directory or external BIOS. */
    }
}

static uint32_t expand5(unsigned n) {
    return (n << 3) | (n >> 2);
}

static void video(const void *data, unsigned width, unsigned height, size_t pitch) {
    /* A NULL callback repeats the previous image. The core owns data only
       for the duration of the callback, and its stride can exceed 240. */
    bool wide = format == RETRO_PIXEL_FORMAT_XRGB8888;
    bool rgb565 = format == RETRO_PIXEL_FORMAT_RGB565;
    if (!data || data == RETRO_HW_FRAME_BUFFER_VALID ||
        width != WIDTH || height != HEIGHT || pitch < WIDTH * (wide ? 4u : 2u))
        return;
    for (unsigned y = 0; y < HEIGHT; ++y) {
        const uint8_t *row = (const uint8_t *)data + y * pitch;
        for (unsigned x = 0; x < WIDTH; ++x) {
            if (wide) {
                uint32_t p;
                memcpy(&p, row + 4*x, sizeof p);
                frame[y][x] = p & 0xffffffu;
            } else {
                uint16_t p;
                memcpy(&p, row + 2*x, sizeof p);
                unsigned r = (p >> (rgb565 ? 11 : 10)) & 31;
                unsigned g = (p >> 5) & (rgb565 ? 63 : 31);
                unsigned b = p & 31;
                g = rgb565 ? ((g << 2) | (g >> 4)) : expand5(g);
                frame[y][x] = (expand5(r) << 16) | (g << 8) | expand5(b);
            }
        }
    }
    have_frame = true;
}

static void audio(int16_t left, int16_t right) {
    const int16_t pair[] = {left, right};
    sound_write(pair, 1);
}

static size_t batch(const int16_t *samples, size_t count) {
    sound_write(samples, count);
    return count;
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
    fps = sample_rate = 0;
}

int gba_open(const uint8_t *rom, unsigned len) {
    if (!rom || !len || retro_api_version() != RETRO_API_VERSION) return 0;
    gba_close();
    format = RETRO_PIXEL_FORMAT_0RGB1555;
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
        return 0;
    }
    loaded = true;
    struct retro_system_av_info av = {0};
    retro_get_system_av_info(&av);
    if (av.geometry.base_width != WIDTH || av.geometry.base_height != HEIGHT) {
        gba_close();
        return 0;
    }
    fps = av.timing.fps;
    sample_rate = av.timing.sample_rate;
    return 1;
}

double gba_fps(void) { return fps; }
int gba_volume(unsigned percent) { return sound_set(sample_rate, percent); }

void gba_run(unsigned count, unsigned buttons, uint32_t *out, unsigned speed) {
    if (!loaded) return;
    keys = buttons;
    sound_speed(speed);
    for (unsigned i = 0; i < count; ++i) retro_run();
    if (out && have_frame) memcpy(out, frame, sizeof frame);
}

unsigned gba_state_size(void) {
    size_t n = loaded ? retro_serialize_size() : 0;
    return n <= UINT_MAX ? (unsigned)n : 0;
}

int gba_save(uint8_t *dst, unsigned len) {
    return loaded && dst && len && retro_serialize(dst, len);
}

int gba_restore(const uint8_t *src, unsigned len) {
    if (!loaded || !src || !len || !retro_unserialize(src, len)) return 0;
    have_frame = false;
    return 1;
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
    /* Before first access mGBA exposes its maximum save capacity. Smaller
       cartridges only populate the prefix; the rest stays erased (0xff). */
    if (!src || !len || len > gba_ram_size()) return 0;
    void *ram = retro_get_memory_data(RETRO_MEMORY_SAVE_RAM);
    if (!ram) return 0;
    memcpy(ram, src, len);
    return 1;
}
