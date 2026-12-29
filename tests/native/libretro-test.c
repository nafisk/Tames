#include <string.h>
#include "libretro.h"

static retro_environment_t environment;
static retro_video_refresh_t video;
static retro_audio_sample_batch_t batch;
static retro_audio_sample_t sample;
static retro_input_poll_t poll_input;
static retro_input_state_t input;
static unsigned step;
static uint8_t cartridge, banks[2][2];
static unsigned live;

void retro_set_environment(retro_environment_t cb) { environment = cb; }
void retro_set_video_refresh(retro_video_refresh_t cb) { video = cb; }
void retro_set_audio_sample_batch(retro_audio_sample_batch_t cb) { batch = cb; }
void retro_set_audio_sample(retro_audio_sample_t cb) { sample = cb; }
void retro_set_input_poll(retro_input_poll_t cb) { poll_input = cb; }
void retro_set_input_state(retro_input_state_t cb) { input = cb; }

unsigned retro_api_version(void) { return RETRO_API_VERSION; }
void retro_init(void) {}
void retro_deinit(void) {}
void retro_reset(void) { step = 0; }
void retro_unload_game(void) {}
void retro_get_system_info(struct retro_system_info *info) {
    *info = (struct retro_system_info){"Callback fixture", "1", "bin", false, false};
}
void retro_get_system_av_info(struct retro_system_av_info *info) {
    *info = (struct retro_system_av_info){{2, 2, 2, 2, 1.0f}, {60.0, 48000.0}};
}
bool retro_load_game(const struct retro_game_info *game) {
    if (!game || !game->data || game->size != 1) return false;
    cartridge = *(const uint8_t *)game->data;
    live = 0;
    memset(banks, 0, sizeof banks);
    enum retro_pixel_format format = cartridge ? RETRO_PIXEL_FORMAT_XRGB8888 : RETRO_PIXEL_FORMAT_RGB565;
    bool dupe = false;
    const char *dir = NULL;
    retro_reset();
    return !environment(RETRO_ENVIRONMENT_GET_SYSTEM_DIRECTORY, &dir) && !dir &&
           !environment(RETRO_ENVIRONMENT_GET_SAVE_DIRECTORY, &dir) && !dir &&
           environment(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &format) &&
           environment(RETRO_ENVIRONMENT_GET_CAN_DUPE, &dupe) && dupe;
}

static int button_a(unsigned port) {
    return input(port, RETRO_DEVICE_JOYPAD, 0, RETRO_DEVICE_ID_JOYPAD_A);
}

void retro_run(void) {
    static uint16_t pixels[2][3];
    static uint32_t wide[2];
    static int16_t samples[4];
    struct retro_system_av_info next = {{2, 1, 2, 2, 2.0f}, {50.0, 32000.0}};
    ++step;
    poll_input();
    if (cartridge) {
        if (step == 2 && !button_a(0)) {
            // No mode announcement after restore. Repeat the saved wide frame.
            video(NULL, 2, 1, sizeof wide);
            sample(-2, 2);
            return;
        }
        if (step == 1) {
            banks[live][0] = 0xa5;
            banks[live][1] = 0x5a;
        }
        if (step == 1 && button_a(0)) sample(1, 2); // Old timing must not mix with the new video.
        environment(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &next);
        wide[0] = 0x123456;
        wide[1] = 0x789abc;
        video(wide, 2, 1, sizeof wide);
        memset(wide, 0, sizeof wide);
        sample(-1, 1);
        // The new mode permits 672 total frames, less than the shared capacity.
        if (step == 2) batch((const int16_t *)(uintptr_t)1, 672);
        return;
    }

    if (step == 3) {
        struct retro_game_geometry narrow = {1, 2, 0, 0, 0.5f};
        environment(RETRO_ENVIRONMENT_SET_GEOMETRY, &narrow);
    }
    samples[0] = 100 + button_a(0);
    poll_input();
    samples[1] = -100 - button_a(0);
    samples[2] = 200 + (int)step;
    samples[3] = -200 - button_a(1);
    batch(samples, 2);
    memset(samples, 0, sizeof samples);

    if (step == 2) {
        video(NULL, 2, 2, sizeof pixels[0]);
        return;
    }
    pixels[0][0] = 0xf800;
    pixels[0][1] = 0x07e0;
    pixels[1][0] = 0x001f;
    pixels[1][1] = 0xffff;
    if (step == 4) {
        // An invalid pitch must be rejected before dereferencing the pointer.
        video((const void *)(uintptr_t)1, 1, 2, 1);
        return;
    }
    video(pixels, step == 3 ? 1 : 2, 2, sizeof pixels[0]);
    memset(pixels, 0, sizeof pixels);
}

void *retro_get_memory_data(unsigned id) {
    if (id == RETRO_MEMORY_SAVE_RAM) return &banks[live][0];
    if (id == RETRO_MEMORY_RTC) return &banks[live][1];
    return NULL;
}
size_t retro_get_memory_size(unsigned id) {
    if (!cartridge) return 0;
    if (cartridge == 3 && id == RETRO_MEMORY_SAVE_RAM) return 2;
    if (cartridge == 4 && id == RETRO_MEMORY_RTC) return SIZE_MAX;
    return retro_get_memory_data(id) ? 1 : 0;
}

size_t retro_serialize_size(void) {
    if (cartridge == 2) return SIZE_MAX;
    return cartridge ? 2 : 1;
}
bool retro_serialize(void *p, size_t n) {
    if (!p || n != retro_serialize_size() || step > UINT8_MAX) return false;
    memset(p, (uint8_t)step, n);
    return true;
}
bool retro_unserialize(const void *p, size_t n) {
    if (!p || n != retro_serialize_size() ||
        (cartridge && (banks[live][0] != 0xa5 || banks[live][1] != 0x5a)))
        return false;
    step = *(const uint8_t *)p;
    unsigned old = live;
    live ^= 1;
    memcpy(banks[live], banks[old], sizeof banks[old]);
    /* State 1 poisons stale reads. Faults leave stale bytes looking valid. */
    switch (step) {
        case 1: memset(banks[old], 0, sizeof banks[old]); break;
        case 2: banks[live][0] ^= 1; break;
        case 3: banks[live][1] ^= 1; break;
        case 4: ++step; break;
    }
    return true;
}

unsigned retro_get_region(void) { return RETRO_REGION_NTSC; }
void retro_set_controller_port_device(unsigned port, unsigned device) {
    (void)port; (void)device;
}
void retro_cheat_reset(void) {}
void retro_cheat_set(unsigned index, bool enabled, const char *code) {
    (void)index; (void)enabled; (void)code;
}
bool retro_load_game_special(unsigned type, const struct retro_game_info *games, size_t n) {
    (void)type; (void)games; (void)n;
    return false;
}
