#include <math.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include "libretro.h"

extern int gba_build(uint8_t *dst, unsigned capacity);
extern int gba_open(const uint8_t *rom, unsigned len);
extern void gba_close(void);
extern unsigned gba_width(void);
extern unsigned gba_height(void);
extern double gba_aspect(void);
extern double gba_fps(void);
extern double gba_sample_rate(void);
extern int gba_last_error(void);
extern int gba_frame_status(void);
extern int gba_seed_frame(const uint8_t *src, unsigned length);
extern int gba_seed_cartridge(int type, const uint8_t *ram, unsigned len,
                              const uint8_t *clock, unsigned clock_len);
extern int gba_read_ram(uint8_t *dst, unsigned len);
extern int gba_get_clock(uint8_t *dst, unsigned len);
extern void gba_reset(void);
extern void gba_reset_audio(void);
extern int gba_step(unsigned buttons, uint32_t *out, unsigned out_bytes,
                    int16_t *samples, unsigned sample_bytes);

#define CHECK(cond) do { \
    if (!(cond)) { \
        fprintf(stderr, "FAIL %s:%d: %s\n", __FILE__, __LINE__, #cond); \
        exit(1); \
    } \
} while (0)

enum { W = 240, H = 160, FRAME_BYTES = W * H * 4 };
static const double REF_FPS = 16777216.0 / 280896.0;
static const double REF_ASPECT = 1.5;

const uint32_t GBASavestateVersion = 11u;
static uint8_t memory[131072];
static int64_t rtc[2];
static bool has_clock;
static int memory_type;
static unsigned memory_size;
int tames_prepare_seed(int type, unsigned length) {
    memory_type = type;
    memory_size = length;
    return 1;
}
int tames_ram_type(void) { return memory_type; }
int tames_clock(int64_t pair[2], int restore) {
    if (!has_clock) return 0;
    if (restore) memcpy(rtc, pair, sizeof rtc);
    else memcpy(pair, rtc, sizeof rtc);
    return 1;
}
void tames_civil_time(int64_t milliseconds) { (void)milliseconds; }
void tames_reset_audio(int hardware_reset) { (void)hardware_reset; }

static retro_environment_t env_cb;
static retro_video_refresh_t video_cb;
static retro_audio_sample_t audio_cb;
static retro_audio_sample_batch_t batch_cb;
static retro_input_poll_t poll_cb;
static retro_input_state_t input_cb;

static struct retro_system_av_info mock_av;
static unsigned mock_api_version;
static bool mock_load_ok;
static int mock_init_format;
static int mock_open_fault;
static int mock_step_mode;
static unsigned init_calls, deinit_calls, load_calls, unload_calls, run_calls;
static uint8_t raw_video[(W * 4 + 32) * H];
static int16_t raw_audio[8192 * 2];
static uint32_t out_frame[W * H];
static int16_t out_audio[4096 * 2];

enum {
    OPEN_OK = 0,
    OPEN_BAD_PIXEL_FORMAT,
    OPEN_NULL_PIXEL_FORMAT,
    OPEN_NULL_CAN_DUPE,
    OPEN_HW_RENDER,
    OPEN_HW_NEGOTIATION,
    OPEN_BAD_ROTATION,
    OPEN_NULL_ROTATION,
    OPEN_EARLY_VIDEO,
    OPEN_EARLY_AUDIO
};

enum {
    STEP_FULL_RGB565 = 0,
    STEP_FULL_RGB1555,
    STEP_FULL_XRGB8888,
    STEP_FIRST_REPEAT,
    STEP_NULL_REPEAT,
    STEP_NULL_REPEAT_BAD_GEOM,
    STEP_NO_VIDEO,
    STEP_DOUBLE_VIDEO,
    STEP_HW_BUFFER,
    STEP_BAD_STRIDE_SHORT,
    STEP_BAD_STRIDE_ZERO,
    STEP_BAD_STRIDE_HUGE,
    STEP_BAD_VIDEO_GEOM,
    STEP_AUDIO_OVERFLOW_SINGLE,
    STEP_AUDIO_OVERFLOW_SPLIT,
    STEP_AUDIO_OVERFLOW_SAMPLE,
    STEP_AUDIO_NULL_BATCH,
    STEP_ENV_HW_RENDER,
    STEP_ENV_BAD_FORMAT,
    STEP_ENV_AV_50HZ,
    STEP_ENV_AV_GEOM,
    STEP_ENV_AV_ASPECT,
    STEP_ENV_AV_RATE,
    STEP_ENV_AV_NULL,
    STEP_ENV_GEOM_BAD_DIM,
    STEP_ENV_GEOM_BAD_ASPECT,
    STEP_ENV_GEOM_NAN,
    STEP_ENV_GEOM_NULL,
    STEP_ENV_VALID_UPDATES
};

static void reset_mock(void) {
    mock_api_version = RETRO_API_VERSION;
    mock_load_ok = true;
    mock_init_format = RETRO_PIXEL_FORMAT_RGB565;
    mock_open_fault = OPEN_OK;
    mock_step_mode = STEP_FULL_RGB565;
    mock_av.geometry.base_width = W;
    mock_av.geometry.base_height = H;
    mock_av.geometry.max_width = W;
    mock_av.geometry.max_height = H;
    mock_av.geometry.aspect_ratio = (float)REF_ASPECT;
    mock_av.timing.fps = 16777216.0f / 280896.0f;
    mock_av.timing.sample_rate = 65536.0;
    init_calls = deinit_calls = load_calls = unload_calls = run_calls = 0;
}

unsigned retro_api_version(void) { return mock_api_version; }
void retro_set_environment(retro_environment_t cb) { env_cb = cb; }
void retro_set_video_refresh(retro_video_refresh_t cb) { video_cb = cb; }
void retro_set_audio_sample(retro_audio_sample_t cb) { audio_cb = cb; }
void retro_set_audio_sample_batch(retro_audio_sample_batch_t cb) { batch_cb = cb; }
void retro_set_input_poll(retro_input_poll_t cb) { poll_cb = cb; }
void retro_set_input_state(retro_input_state_t cb) { input_cb = cb; }

void retro_init(void) {
    ++init_calls;
    if (mock_open_fault == OPEN_BAD_PIXEL_FORMAT) {
        enum retro_pixel_format bad = (enum retro_pixel_format)77;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &bad));
        return;
    }
    if (mock_open_fault == OPEN_NULL_PIXEL_FORMAT) {
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, NULL));
        return;
    }
    enum retro_pixel_format fmt = (enum retro_pixel_format)mock_init_format;
    CHECK(env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &fmt));
    CHECK(env_cb(RETRO_ENVIRONMENT_GET_INPUT_BITMASKS, NULL));
    if (mock_open_fault == OPEN_NULL_CAN_DUPE) {
        CHECK(!env_cb(RETRO_ENVIRONMENT_GET_CAN_DUPE, NULL));
    } else {
        bool can_dupe = false;
        CHECK(env_cb(RETRO_ENVIRONMENT_GET_CAN_DUPE, &can_dupe));
        CHECK(can_dupe);
    }
}

void retro_deinit(void) { ++deinit_calls; }

bool retro_load_game(const struct retro_game_info *info) {
    (void)info;
    ++load_calls;
    if (mock_open_fault == OPEN_HW_RENDER) {
        int dummy = 0;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_HW_RENDER, &dummy));
    } else if (mock_open_fault == OPEN_HW_NEGOTIATION) {
        int dummy = 0;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_HW_RENDER_CONTEXT_NEGOTIATION_INTERFACE, &dummy));
    } else if (mock_open_fault == OPEN_BAD_ROTATION) {
        unsigned rot = 1;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_ROTATION, &rot));
    } else if (mock_open_fault == OPEN_NULL_ROTATION) {
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_ROTATION, NULL));
    } else if (mock_open_fault == OPEN_EARLY_VIDEO) {
        video_cb(raw_video, W, H, W * 2);
    } else if (mock_open_fault == OPEN_EARLY_AUDIO) {
        batch_cb(raw_audio, 4);
    } else {
        unsigned rot = 0;
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_ROTATION, &rot));
    }
    return mock_load_ok;
}

void retro_unload_game(void) { ++unload_calls; }
void retro_get_system_av_info(struct retro_system_av_info *info) { *info = mock_av; }
void retro_reset(void) {}
size_t retro_serialize_size(void) { return 0; }
bool retro_serialize(void *data, size_t size) { (void)data; (void)size; return false; }
bool retro_unserialize(const void *data, size_t size) { (void)data; (void)size; return false; }
size_t retro_get_memory_size(unsigned id) { (void)id; return memory_size; }
void *retro_get_memory_data(unsigned id) { (void)id; return memory; }

static void fill_solid_565(uint16_t pixel, size_t pitch) {
    memset(raw_video, 0xaa, sizeof raw_video);
    for (size_t y = 0; y < H; ++y) {
        uint8_t *row = raw_video + y * pitch;
        for (size_t x = 0; x < W; ++x) memcpy(row + 2 * x, &pixel, sizeof pixel);
    }
}

static void fill_solid_32(uint32_t pixel, size_t pitch) {
    memset(raw_video, 0xaa, sizeof raw_video);
    for (size_t y = 0; y < H; ++y) {
        uint8_t *row = raw_video + y * pitch;
        for (size_t x = 0; x < W; ++x) memcpy(row + 4 * x, &pixel, sizeof pixel);
    }
}

void retro_run(void) {
    ++run_calls;
    poll_cb();
    (void)input_cb(0, RETRO_DEVICE_JOYPAD, 0, RETRO_DEVICE_ID_JOYPAD_MASK);

    switch (mock_step_mode) {
    case STEP_FULL_RGB565: {
        enum retro_pixel_format fmt = RETRO_PIXEL_FORMAT_RGB565;
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &fmt));
        fill_solid_565(0xf800u, W * 2 + 13);
        video_cb(raw_video, W, H, W * 2 + 13);
        raw_audio[0] = 123; raw_audio[1] = -456;
        CHECK(batch_cb(raw_audio, 64) == 64);
        break;
    }
    case STEP_FULL_RGB1555: {
        enum retro_pixel_format fmt = RETRO_PIXEL_FORMAT_0RGB1555;
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &fmt));
        fill_solid_565(0x03e0u, W * 2 + 7);
        video_cb(raw_video, W, H, W * 2 + 7);
        CHECK(batch_cb(raw_audio, 32) == 32);
        break;
    }
    case STEP_FULL_XRGB8888: {
        enum retro_pixel_format fmt = RETRO_PIXEL_FORMAT_XRGB8888;
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &fmt));
        fill_solid_32(0x120000ffu, W * 4 + 11);
        video_cb(raw_video, W, H, W * 4 + 11);
        CHECK(batch_cb(raw_audio, 16) == 16);
        break;
    }
    case STEP_FIRST_REPEAT:
        video_cb(NULL, W, H, W * 2);
        CHECK(batch_cb(raw_audio, 8) == 0);
        break;
    case STEP_NULL_REPEAT:
        video_cb(NULL, W, H, W * 2);
        CHECK(batch_cb(raw_audio, 8) == 8);
        break;
    case STEP_NULL_REPEAT_BAD_GEOM:
        video_cb(NULL, 160, 144, 320);
        break;
    case STEP_NO_VIDEO:
        CHECK(batch_cb(raw_audio, 8) == 8);
        break;
    case STEP_DOUBLE_VIDEO:
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        video_cb(raw_video, W, H, W * 2);
        break;
    case STEP_HW_BUFFER:
        video_cb(RETRO_HW_FRAME_BUFFER_VALID, W, H, W * 2);
        break;
    case STEP_BAD_STRIDE_SHORT:
        video_cb(raw_video, W, H, W * 2 - 2);
        break;
    case STEP_BAD_STRIDE_ZERO:
        video_cb(raw_video, W, H, 0);
        break;
    case STEP_BAD_STRIDE_HUGE:
        video_cb(raw_video, W, H, (1u << 20) + 4u);
        break;
    case STEP_BAD_VIDEO_GEOM:
        video_cb(raw_video, 160, 144, 320);
        break;
    case STEP_AUDIO_OVERFLOW_SINGLE:
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        CHECK(batch_cb(raw_audio, 4097) == 0);
        break;
    case STEP_AUDIO_OVERFLOW_SPLIT:
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        CHECK(batch_cb(raw_audio, 4096) == 4096);
        CHECK(batch_cb(raw_audio, 1) == 0);
        break;
    case STEP_AUDIO_OVERFLOW_SAMPLE:
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        CHECK(batch_cb(raw_audio, 4096) == 4096);
        audio_cb(1, 2);
        break;
    case STEP_AUDIO_NULL_BATCH:
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        CHECK(batch_cb(NULL, 4) == 0);
        break;
    case STEP_ENV_HW_RENDER: {
        int dummy = 0;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_HW_RENDER, &dummy));
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        break;
    }
    case STEP_ENV_BAD_FORMAT: {
        enum retro_pixel_format bad = (enum retro_pixel_format)99;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &bad));
        fill_solid_565(0xf800u, W * 2);
        video_cb(raw_video, W, H, W * 2);
        break;
    }
    case STEP_ENV_AV_50HZ: {
        struct retro_system_av_info av = mock_av;
        av.timing.fps = 50.0;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &av));
        break;
    }
    case STEP_ENV_AV_GEOM: {
        struct retro_system_av_info av = mock_av;
        av.geometry.base_width = 160;
        av.geometry.base_height = 144;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &av));
        break;
    }
    case STEP_ENV_AV_ASPECT: {
        struct retro_system_av_info av = mock_av;
        av.geometry.aspect_ratio = 4.0f / 3.0f;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &av));
        break;
    }
    case STEP_ENV_AV_RATE: {
        struct retro_system_av_info av = mock_av;
        av.timing.sample_rate = 48000.0;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &av));
        break;
    }
    case STEP_ENV_AV_NULL:
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, NULL));
        break;
    case STEP_ENV_GEOM_BAD_DIM: {
        struct retro_game_geometry geo = mock_av.geometry;
        geo.base_width = 241;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_GEOMETRY, &geo));
        break;
    }
    case STEP_ENV_GEOM_BAD_ASPECT: {
        struct retro_game_geometry geo = mock_av.geometry;
        geo.aspect_ratio = (float)(REF_ASPECT * 1.0002);
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_GEOMETRY, &geo));
        break;
    }
    case STEP_ENV_GEOM_NAN: {
        struct retro_game_geometry geo = mock_av.geometry;
        geo.aspect_ratio = (float)NAN;
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_GEOMETRY, &geo));
        break;
    }
    case STEP_ENV_GEOM_NULL:
        CHECK(!env_cb(RETRO_ENVIRONMENT_SET_GEOMETRY, NULL));
        break;
    case STEP_ENV_VALID_UPDATES: {
        struct retro_system_av_info av = mock_av;
        av.timing.fps = REF_FPS * 1.00005;
        av.geometry.aspect_ratio = (float)(REF_ASPECT * 0.99995);
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO, &av));
        struct retro_game_geometry geo = av.geometry;
        geo.max_width = 999; /* Ignored by libretro SET_GEOMETRY. */
        geo.max_height = 999;
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_GEOMETRY, &geo));
        enum retro_pixel_format fmt = RETRO_PIXEL_FORMAT_RGB565;
        CHECK(env_cb(RETRO_ENVIRONMENT_SET_PIXEL_FORMAT, &fmt));
        fill_solid_565(0x001fu, W * 2);
        video_cb(raw_video, W, H, W * 2);
        break;
    }
    }
}

static const uint8_t dummy_rom[192] = { 1 };

static void expect_open_fail(int expected_err, unsigned expect_unload) {
    int rc = gba_open(dummy_rom, sizeof dummy_rom);
    CHECK(rc == -expected_err);
    CHECK(gba_last_error() == expected_err);
    CHECK(gba_width() == 0 && gba_height() == 0 && gba_fps() == 0.0 && gba_aspect() == 0.0 && gba_sample_rate() == 0.0);
    CHECK(unload_calls == expect_unload);
    CHECK(deinit_calls == 1);
    CHECK(gba_frame_status() == -1);
    CHECK(gba_step(0, out_frame, sizeof out_frame, out_audio, sizeof out_audio) == -2);
}

int main(void) {
    uint8_t build_buf[1024];
    CHECK(gba_build(NULL, sizeof build_buf) == 0);
    CHECK(gba_build(build_buf, 4) == 0);
    int build_len = gba_build(build_buf, sizeof build_buf);
    CHECK(build_len > 20 && strstr((const char *)build_buf, "\"abi\":4") != NULL);

    static uint8_t seed[131072], got[131072];
    uint8_t clock[20] = "RTC1", result[20];
    clock[4] = 17;
    clock[12] = 37;
    seed[65535] = 1;
    seed[65536] = 2;
    seed[131071] = 3;
    reset_mock();
    has_clock = true;
    CHECK(gba_open(dummy_rom, sizeof dummy_rom) == 1);
    CHECK(gba_seed_cartridge(3, seed, sizeof seed, NULL, 0) == -13);
    CHECK(memory_size == 0 && run_calls == 0);
    gba_close();
    CHECK(gba_open(dummy_rom, sizeof dummy_rom) == 1);
    CHECK(gba_seed_cartridge(2, seed, sizeof seed, clock, sizeof clock) == -12);
    CHECK(memory_size == 0 && run_calls == 0);
    gba_close();
    CHECK(gba_open(dummy_rom, sizeof dummy_rom) == 1);
    CHECK(gba_seed_cartridge(3, seed, sizeof seed, clock, sizeof clock) == 1);
    CHECK(gba_read_ram(got, sizeof got) == 1 && !memcmp(got, seed, sizeof seed));
    CHECK(gba_get_clock(result, sizeof result) == 1 && !memcmp(result, clock, sizeof clock));
    CHECK(gba_seed_cartridge(3, seed, sizeof seed, clock, sizeof clock) == 0);
    CHECK(run_calls == 0 && gba_frame_status() == 0);
    gba_close();
    has_clock = false;

    /* 1. Exact dimensions, sample rate, and 0.01% aspect/fps failures during open. */
    const double bad_fps[] = {50.0, 60.0, REF_FPS * 1.00011, REF_FPS * 0.99989, 0.0, -REF_FPS, NAN, INFINITY, -INFINITY};
    for (size_t i = 0; i < sizeof bad_fps / sizeof bad_fps[0]; ++i) {
        reset_mock();
        mock_av.timing.fps = bad_fps[i];
        expect_open_fail(5, 1);
    }

    const unsigned bad_dims[][4] = {
        {160, 144, 160, 144}, {239, 160, 240, 160}, {240, 161, 240, 160},
        {0, 160, 240, 160}, {240, 160, 256, 160}, {240, 160, 240, 224}
    };
    for (size_t i = 0; i < sizeof bad_dims / sizeof bad_dims[0]; ++i) {
        reset_mock();
        mock_av.geometry.base_width = bad_dims[i][0];
        mock_av.geometry.base_height = bad_dims[i][1];
        mock_av.geometry.max_width = bad_dims[i][2];
        mock_av.geometry.max_height = bad_dims[i][3];
        expect_open_fail(3, 1);
    }

    const float bad_aspects[] = {4.0f / 3.0f, 10.0f / 9.0f, 0.0f, -1.5f,
        (float)(REF_ASPECT * 1.00015), (float)(REF_ASPECT * 0.99985),
        (float)NAN, (float)INFINITY, (float)-INFINITY};
    for (size_t i = 0; i < sizeof bad_aspects / sizeof bad_aspects[0]; ++i) {
        reset_mock();
        mock_av.geometry.aspect_ratio = bad_aspects[i];
        expect_open_fail(4, 1);
    }

    const double bad_rates[] = {48000.0, 65535.0, 65537.0, 131072.0, 0.0, -65536.0, NAN, INFINITY, -INFINITY};
    for (size_t i = 0; i < sizeof bad_rates / sizeof bad_rates[0]; ++i) {
        reset_mock();
        mock_av.timing.sample_rate = bad_rates[i];
        expect_open_fail(6, 1);
    }

    /* 2. Incompatible callbacks during open. */
    const int init_faults[] = {OPEN_BAD_PIXEL_FORMAT, OPEN_NULL_PIXEL_FORMAT, OPEN_NULL_CAN_DUPE};
    for (size_t i = 0; i < sizeof init_faults / sizeof init_faults[0]; ++i) {
        reset_mock();
        mock_open_fault = init_faults[i];
        expect_open_fail(7, 0);
        CHECK(load_calls == 0);
    }

    const int load_faults[] = {OPEN_HW_RENDER, OPEN_HW_NEGOTIATION, OPEN_BAD_ROTATION,
        OPEN_NULL_ROTATION, OPEN_EARLY_VIDEO, OPEN_EARLY_AUDIO};
    for (size_t i = 0; i < sizeof load_faults / sizeof load_faults[0]; ++i) {
        reset_mock();
        mock_open_fault = load_faults[i];
        expect_open_fail(7, 1);
    }

    /* 3. Tolerance pass edges (within 0.01%). */
    reset_mock();
    mock_av.timing.fps = REF_FPS * 1.00009;
    mock_av.geometry.aspect_ratio = (float)(REF_ASPECT * 0.99991);
    CHECK(gba_open(dummy_rom, sizeof dummy_rom) == 1);
    CHECK(gba_width() == W && gba_height() == H && gba_sample_rate() == 65536.0);
    CHECK(fabs(gba_fps() - REF_FPS * 1.00009) < 1e-9);
    CHECK(fabs(gba_aspect() - (double)mock_av.geometry.aspect_ratio) < 1e-9);
    CHECK(gba_open(dummy_rom, sizeof dummy_rom) == -1); /* Busy guard preserves session. */
    CHECK(gba_last_error() == 0);
    gba_close();

    /* 4. First repeat, missing picture, bad stride/format/length, overflow and runtime callbacks. */
    reset_mock();
    CHECK(gba_open(dummy_rom, sizeof dummy_rom) == 1);
    CHECK(gba_frame_status() == 0);

    /* Buffer length rejections must happen before retro_run. */
    CHECK(gba_step(0, out_frame, FRAME_BYTES - 4, out_audio, sizeof out_audio) == -8);
    CHECK(gba_step(0, out_frame, 0, out_audio, sizeof out_audio) == -8);
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, 0) == -10);
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, 2) == -10);
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio + 4) == -10);
    CHECK(gba_seed_frame((const uint8_t *)out_frame, FRAME_BYTES - 4) == 0);
    CHECK(run_calls == 0);

    /* First repeat before any complete picture fails cleanly and leaves out_frame untouched. */
    memset(out_frame, 0x55, sizeof out_frame);
    mock_step_mode = STEP_FIRST_REPEAT;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == -9);
    CHECK(gba_last_error() == 9 && gba_frame_status() == -1 && out_frame[0] == 0x55555555u);

    /* Missing video callback fails cleanly. */
    mock_step_mode = STEP_NO_VIDEO;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == -11);
    CHECK(gba_last_error() == 11 && out_frame[0] == 0x55555555u);

    /* Valid full frames across all 3 software formats with padded strides. */
    mock_step_mode = STEP_FULL_RGB565;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 64);
    CHECK(gba_frame_status() == 1 && out_frame[0] == 0xffff0000u && out_frame[W * H - 1] == 0xffff0000u);
    CHECK(out_audio[0] == 123 && out_audio[1] == -456);

    /* Valid NULL repeat after a complete picture preserves exact pixels. */
    memset(out_frame, 0, sizeof out_frame);
    mock_step_mode = STEP_NULL_REPEAT;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 8);
    CHECK(gba_frame_status() == 2 && out_frame[0] == 0xffff0000u);

    mock_step_mode = STEP_FULL_RGB1555;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 32);
    CHECK(out_frame[0] == 0xff00ff00u);

    mock_step_mode = STEP_FULL_XRGB8888;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 16);
    CHECK(out_frame[0] == 0xff0000ffu);

    /* Restore RGB565 format so step_faults exercise 2-byte pitch paths cleanly. */
    mock_step_mode = STEP_FULL_RGB565;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 64);
    CHECK(out_frame[0] == 0xffff0000u);

    /* Every step-time fault fails with its distinct code and never overwrites out_frame. */
    const struct { int mode; int err; } step_faults[] = {
        {STEP_NULL_REPEAT_BAD_GEOM, 3},
        {STEP_DOUBLE_VIDEO, 7},
        {STEP_HW_BUFFER, 8},
        {STEP_BAD_STRIDE_SHORT, 8},
        {STEP_BAD_STRIDE_ZERO, 8},
        {STEP_BAD_STRIDE_HUGE, 8},
        {STEP_BAD_VIDEO_GEOM, 3},
        {STEP_AUDIO_OVERFLOW_SINGLE, 10},
        {STEP_AUDIO_OVERFLOW_SPLIT, 10},
        {STEP_AUDIO_OVERFLOW_SAMPLE, 10},
        {STEP_AUDIO_NULL_BATCH, 7},
        {STEP_ENV_HW_RENDER, 7},
        {STEP_ENV_BAD_FORMAT, 7},
        {STEP_ENV_AV_50HZ, 5},
        {STEP_ENV_AV_GEOM, 3},
        {STEP_ENV_AV_ASPECT, 4},
        {STEP_ENV_AV_RATE, 6},
        {STEP_ENV_AV_NULL, 7},
        {STEP_ENV_GEOM_BAD_DIM, 3},
        {STEP_ENV_GEOM_BAD_ASPECT, 4},
        {STEP_ENV_GEOM_NAN, 4},
        {STEP_ENV_GEOM_NULL, 7}
    };
    for (size_t i = 0; i < sizeof step_faults / sizeof step_faults[0]; ++i) {
        out_frame[0] = 0x13579bdfu;
        out_audio[0] = 0x1234;
        mock_step_mode = step_faults[i].mode;
        int rc = gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio);
        CHECK(rc == -step_faults[i].err);
        CHECK(gba_last_error() == step_faults[i].err);
        CHECK(gba_frame_status() == -1);
        CHECK(out_frame[0] == 0x13579bdfu);
        CHECK(out_audio[0] == 0x1234);
        mock_step_mode = STEP_NULL_REPEAT;
        CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 8);
        CHECK(out_frame[0] == 0xffff0000u);
    }

    /* Valid runtime AV/geometry updates within 0.01% succeed. */
    mock_step_mode = STEP_ENV_VALID_UPDATES;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 0);
    CHECK(gba_frame_status() == 1 && out_frame[0] == 0xff0000ffu);

    /* Reset clears prior picture, so an immediate NULL repeat is rejected again. */
    gba_reset();
    CHECK(gba_frame_status() == 0);
    mock_step_mode = STEP_FIRST_REPEAT;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == -9);

    /* Seeded frame satisfies prior-picture requirement for NULL repeats. */
    for (size_t i = 0; i < W * H; ++i) out_frame[i] = 0x00112233u;
    CHECK(gba_seed_frame((const uint8_t *)out_frame, FRAME_BYTES) == 1);
    CHECK(gba_frame_status() == 2);
    memset(out_frame, 0, sizeof out_frame);
    mock_step_mode = STEP_NULL_REPEAT;
    CHECK(gba_step(0, out_frame, FRAME_BYTES, out_audio, sizeof out_audio) == 8);
    CHECK(gba_frame_status() == 2 && out_frame[0] == 0xff112233u);

    gba_close();
    return 0;
}
