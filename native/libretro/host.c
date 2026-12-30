// One synchronous libretro instance per isolated child. Use the pinned API
// declarations for the function pointers, without linking any core at build time.
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define RETRO_IMPORT_SYMBOLS
#include <windows.h>
#include <wchar.h>
#else
#include <dlfcn.h>
#endif
#include "libretro.h"
#include <math.h>
#include <stdio.h>
#include <string.h>

#define FUNCTIONS(X) \
    X(api_version) X(get_system_info) X(get_system_av_info) X(init) X(deinit) \
    X(set_environment) X(set_video_refresh) X(set_audio_sample) X(set_audio_sample_batch) \
    X(set_input_poll) X(set_input_state) X(set_controller_port_device) X(get_region) \
    X(load_game) X(load_game_special) X(unload_game) X(run) X(reset) \
    X(serialize_size) X(serialize) X(unserialize) X(get_memory_data) X(get_memory_size) \
    X(cheat_reset) X(cheat_set)

// These buffers belong to the caller only for the duration of retro_run.
struct output {
    unsigned buttons, capacity, room, frames;
    uint32_t *pixels;
    int16_t *samples;
    bool video, duplicate, use_burst;
    double *mode;
    const double *modes;
    unsigned count;
};

static struct {
    void *library;
    struct retro_system_av_info av;
    struct output *out;
#define DECLARE(name) __typeof__(&retro_##name) name;
    FUNCTIONS(DECLARE)
#undef DECLARE
    bool initialized, loaded, rejected, configuring, needs_path, overridden;
    char extension[11], filename[16];
    struct retro_game_info_ext content;
    enum retro_pixel_format format;
    struct {
        char key[65], value[129];
        bool supported;
    } options[64];
    unsigned count;
} core;

static bool includes(const char *list, const char *item) {
    size_t length = strlen(item);
    while (list) {
        const char *end = strchr(list, '|');
        size_t n = end ? (size_t)(end - list) : strlen(list);
        if (n == length && !memcmp(list, item, n)) return true;
        list = end ? end + 1 : NULL;
    }
    return false;
}

// Request the original SET_VARIABLES interface. Only the static record's
// choices may be returned, and each must occur in the core's advertised list.
static bool variables(const struct retro_variable *vars) {
    for (unsigned i = 0; i < core.count; ++i) core.options[i].supported = false;
    for (unsigned j = 0; j < 1024; ++j) {
        if (!vars[j].key) {
            for (unsigned i = 0; i < core.count; ++i)
                if (!core.options[i].supported) return false;
            return true;
        }
        for (unsigned i = 0; i < core.count; ++i) {
            if (strcmp(vars[j].key, core.options[i].key)) continue;
            const char *choices = vars[j].value ? strstr(vars[j].value, "; ") : NULL;
            if (core.options[i].supported || !choices || !includes(choices + 2, core.options[i].value))
                return false;
            core.options[i].supported = true;
        }
    }
    return false;
}

static bool override_content(const struct retro_system_content_info_override *rules) {
    if (!rules) return true;
    if (!core.configuring) return false;
    for (unsigned i = 0; i < 64; ++i) {
        if (!rules[i].extensions) return true;
        if (!includes(rules[i].extensions, core.extension)) continue;
        if (core.overridden || rules[i].need_fullpath || rules[i].persistent_data) return false;
        core.overridden = true;
        core.needs_path = false;
    }
    return false;
}

static void describe(const struct retro_system_av_info *av, double *mode) {
    mode[0] = av->geometry.base_width;
    mode[1] = av->geometry.base_height;
    mode[2] = av->geometry.aspect_ratio;
    mode[3] = av->timing.fps;
    mode[4] = av->timing.sample_rate;
}

// Check a change against the declared modes before touching either input buffer.
// SET_GEOMETRY leaves the negotiated maxima and both clocks alone.
static bool change_mode(unsigned command, const void *data) {
    if (!core.out || !data) return false;
    struct retro_system_av_info av = core.av;
    if (command == RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO) {
        av = *(const struct retro_system_av_info *)data;
    } else {
        const struct retro_game_geometry *g = data;
        av.geometry.base_width = g->base_width;
        av.geometry.base_height = g->base_height;
        av.geometry.aspect_ratio = g->aspect_ratio;
    }
    const struct retro_game_geometry *g = &av.geometry;
    if (g->base_width > g->max_width || g->base_height > g->max_height ||
        !(g->aspect_ratio > 0 && g->aspect_ratio <= 64 && av.timing.fps > 0 && av.timing.fps <= 1000))
        return false;
    const double *mode = core.out->modes;
    for (unsigned i = 0; i < core.out->count; ++i, mode += 5) {
        if (g->base_width == mode[0] && g->base_height == mode[1] &&
            fabs(g->aspect_ratio - mode[2]) <= mode[2] * 0.0001 &&
            fabs(av.timing.fps - mode[3]) <= mode[3] * 0.0001 && av.timing.sample_rate == mode[4]) {
            core.av = av;
            return true;
        }
    }
    return false;
}

static bool environment(unsigned command, void *data) {
    switch (command) {
    case RETRO_ENVIRONMENT_SET_CONTENT_INFO_OVERRIDE:
        if (override_content(data)) return true;
        break;
    case RETRO_ENVIRONMENT_GET_GAME_INFO_EXT:
        if (!data || !core.content.data) return false;
        *(struct retro_game_info_ext **)data = &core.content;
        return true;
    case RETRO_ENVIRONMENT_SET_VARIABLES:
        if (data && variables(data)) return true;
        break;
    case RETRO_ENVIRONMENT_GET_VARIABLE: {
        struct retro_variable *var = data;
        if (!var || !var->key) return false;
        var->value = NULL;
        for (unsigned i = 0; i < core.count; ++i) {
            if (core.options[i].supported && !strcmp(var->key, core.options[i].key)) {
                var->value = core.options[i].value;
                return true;
            }
        }
        return false;
    }
    case RETRO_ENVIRONMENT_GET_VARIABLE_UPDATE:
        if (!data) return false;
        *(bool *)data = false;
        return true;
    case RETRO_ENVIRONMENT_GET_INPUT_BITMASKS:
        return true;
    case RETRO_ENVIRONMENT_GET_CAN_DUPE:
        if (!data) break;
        *(bool *)data = true;
        return true;
    case RETRO_ENVIRONMENT_SET_GEOMETRY:
    case RETRO_ENVIRONMENT_SET_SYSTEM_AV_INFO:
        if (change_mode(command, data)) return true;
        break;
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
        if (!core.loaded && data) {
            enum retro_pixel_format format = *(enum retro_pixel_format *)data;
            if (format != RETRO_PIXEL_FORMAT_XRGB8888 && format != RETRO_PIXEL_FORMAT_RGB565) break;
            core.format = format;
            return true;
        }
        break;
    case RETRO_ENVIRONMENT_SHUTDOWN:
    case RETRO_ENVIRONMENT_SET_HW_RENDER_CONTEXT_NEGOTIATION_INTERFACE:
    case RETRO_ENVIRONMENT_SET_HW_RENDER:
    case RETRO_ENVIRONMENT_SET_HW_RENDER | RETRO_ENVIRONMENT_EXPERIMENTAL:
        break;
    default:
        // No filesystem, directories, asynchronous callbacks or other interfaces.
        return false;
    }
    core.rejected = true;
    return false;
}

// The first output callback fixes this step's mode. A later announcement
// only affects subsequent callbacks, which may be in the next retro_run.
static bool same_output(void) {
    struct output *out = core.out;
    if (!out || core.rejected) return false;
    if (!out->video && !out->frames) {
        describe(&core.av, out->mode);
        // The caller reserves across modes. Only the current burst is valid
        // unless the profile supplies an explicit stereo batch limit.
        if (out->use_burst) {
            double burst = ceil(core.av.timing.sample_rate / core.av.timing.fps) + 32;
            if (burst > out->room) return false;
            out->room = (unsigned)burst;
        }
        return true;
    }
    double mode[5];
    describe(&core.av, mode);
    return !memcmp(mode, out->mode, sizeof(mode));
}

static void video(const void *pixels, unsigned width, unsigned height, size_t pitch) {
    struct output *out = core.out;
    const size_t bytes = core.format == RETRO_PIXEL_FORMAT_XRGB8888 ? 4 : 2;
    if (!same_output() || out->video || pixels == RETRO_HW_FRAME_BUFFER_VALID ||
        !width || !height || width > 4096 || height > 4096 || width * height > 4194304 ||
        width != core.av.geometry.base_width || height != core.av.geometry.base_height ||
        width * height > out->capacity || pitch % bytes || pitch / bytes < width ||
        pitch / bytes > 262144 || (uintptr_t)pixels > UINTPTR_MAX - (height - 1) * pitch - width * bytes) {
        core.rejected = true;
        return;
    }
    out->video = true;
    out->duplicate = !pixels;
    if (!pixels) return; // adapterFor owns the last picture, including after restore.
    for (unsigned y = 0; y < height; ++y) {
        const uint8_t *row = (const uint8_t *)pixels + y * pitch;
        uint32_t *dest = out->pixels + y * width;
        if (bytes == 4) {
            memcpy(dest, row, width * bytes);
        } else {
            for (unsigned x = 0; x < width; ++x) {
                uint16_t p;
                memcpy(&p, row + x * bytes, sizeof(p));
                unsigned r = p >> 11, g = (p >> 5) & 63, b = p & 31;
                dest[x] = ((r << 3 | r >> 2) << 16) | ((g << 2 | g >> 4) << 8) | (b << 3 | b >> 2);
            }
        }
    }
}

static size_t batch(const int16_t *samples, size_t frames) {
    struct output *out = core.out;
    if (!frames && out) return 0;
    if (!same_output() || !samples || frames > out->room - out->frames ||
        (uintptr_t)samples > UINTPTR_MAX - frames * 2 * sizeof(*samples)) {
        core.rejected = true;
        return 0;
    }
    memcpy(out->samples + 2 * out->frames, samples, frames * 2 * sizeof(*samples));
    out->frames += frames;
    return frames;
}

static void audio(int16_t left, int16_t right) {
    const int16_t pair[] = {left, right};
    batch(pair, 1);
}

static void poll(void) {}
static int16_t input(unsigned port, unsigned device, unsigned index, unsigned id) {
    if (!core.out || port || index || device != RETRO_DEVICE_JOYPAD) return 0;
    if (id == RETRO_DEVICE_ID_JOYPAD_MASK) return (int16_t)core.out->buttons;
    return id < 16 ? (int16_t)((core.out->buttons >> id) & 1) : 0;
}

#ifdef _WIN32
// The role gate already verified and pinned both images. Accept only the
// registered sibling of this host, with its exact canonical spelling.
static HMODULE open_core(const char *path) {
    HMODULE host;
    wchar_t expected[32768], requested[32768];
    if (!GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS |
            GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT, (LPCWSTR)&core, &host)) return NULL;
    DWORD length = GetModuleFileNameW(host, expected, 32768);
    if (length < 3 || length >= 32768 || expected[1] != L':' || expected[2] != L'\\') return NULL;
    wchar_t *name = wcsrchr(expected, L'\\') + 1;
    if (wcscmp(name, L"libretro-host.dll")) return NULL;
    wcscpy(name, L"fceumm.dll");
    if (!MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, path, -1, requested, 32768) ||
        wcscmp(requested, expected)) return NULL;
    HMODULE pinned = GetModuleHandleW(expected);
    if (!pinned) return NULL;
    HMODULE loaded = LoadLibraryExW(expected, NULL, LOAD_LIBRARY_SEARCH_SYSTEM32);
    if (loaded == pinned) return loaded;
    if (loaded) FreeLibrary(loaded);
    return NULL;
}
#endif

unsigned host_abi(void) { return 1; }

void host_close(void) {
    if (core.loaded) core.unload_game();
    if (core.initialized) core.deinit();
#ifdef _WIN32
    if (core.library) FreeLibrary(core.library);
#else
    if (core.library) dlclose(core.library);
#endif
    memset(&core, 0, sizeof(core));
}

// Fixed-width, zero-terminated key and value records copied before callbacks.
int host_open(const char *path, const char *name, const char *version, const char *extension,
              const char *options, unsigned count) {
    if (core.library || !path ||
#ifndef _WIN32
        path[0] != '/' ||
#endif
        !name || !version || !extension ||
        !*extension || strlen(extension) >= sizeof(core.extension) ||
        !options || count > 64) return 0;
    strcpy(core.extension, extension);
    snprintf(core.filename, sizeof(core.filename), "game.%s", extension);
    core.count = count;
    for (unsigned i = 0; i < count; ++i, options += 194) {
        memcpy(core.options[i].key, options, 65);
        memcpy(core.options[i].value, options + 65, 129);
        if (core.options[i].key[64] || core.options[i].value[128]) goto fail;
    }

#ifdef _WIN32
    core.library = open_core(path);
    if (!core.library) goto fail;
#define RESOLVE(name) do { \
    FARPROC address = GetProcAddress(core.library, "retro_" #name); \
    if (!address) goto fail; \
    memcpy(&core.name, &address, sizeof(core.name)); \
} while (0);
#else
    core.library = dlopen(path, RTLD_NOW | RTLD_LOCAL | RTLD_FIRST);
    if (!core.library) goto fail;
#define RESOLVE(name) if (!(core.name = dlsym(core.library, "retro_" #name))) goto fail;
#endif
    FUNCTIONS(RESOLVE)
#undef RESOLVE
    if (core.api_version() != RETRO_API_VERSION) goto fail;
    struct retro_system_info info = {0};
    core.get_system_info(&info);
    if (!info.library_name || strcmp(info.library_name, name) ||
        !info.library_version || strcmp(info.library_version, version) ||
        !includes(info.valid_extensions, extension)) goto fail;
    core.needs_path = info.need_fullpath;
    core.configuring = true;
    core.set_environment(environment);
    core.configuring = false;
    core.set_video_refresh(video);
    core.set_audio_sample(audio);
    core.set_audio_sample_batch(batch);
    core.set_input_poll(poll);
    core.set_input_state(input);
    if (core.rejected || core.needs_path) goto fail;
    core.init();
    core.initialized = true;
    if (core.rejected) goto fail;
    for (unsigned i = 0; i < core.count; ++i)
        if (!core.options[i].supported) goto fail;
    return 1;
fail:
    host_close();
    return 0;
}

int host_load(const void *bytes, unsigned size, double *mode) {
    if (!core.initialized || core.loaded || core.rejected || !bytes || !size || !mode) return 0;
    const struct retro_game_info game = {.data = bytes, .size = size};
    core.content = (struct retro_game_info_ext){
        .full_path = core.filename, .dir = ".", .name = "game", .ext = core.extension,
        .data = bytes, .size = size
    };
    core.loaded = core.load_game(&game);
    core.content = (struct retro_game_info_ext){0};
    if (!core.loaded || core.rejected) return 0;
    struct retro_system_av_info av = {0};
    core.get_system_av_info(&av);
    if (core.rejected || !core.format ||
        av.geometry.base_width > av.geometry.max_width ||
        av.geometry.base_height > av.geometry.max_height) return 0;
    core.av = av;
    describe(&av, mode);
    return 1;
}

int host_step(unsigned buttons, uint32_t *pixels, unsigned capacity, int16_t *samples,
              unsigned room, unsigned use_burst, double *mode, const double *modes, unsigned count) {
    if (!core.loaded || core.rejected || core.out || !pixels || !samples || !mode ||
        !modes || !count || !room || room > 16384) return -1;
    struct output out = {.buttons = buttons, .pixels = pixels, .capacity = capacity,
        .samples = samples, .room = room, .use_burst = use_burst,
        .mode = mode, .modes = modes, .count = count};
    core.out = &out;
    core.run();
    core.out = NULL;
    if (core.rejected || !out.video) return -1;
    mode[5] = out.duplicate;
    return (int)out.frames;
}

// Check size_t before narrowing for FFI. The binding pins the loaded game's
// exact lengths and passes them back on each operation.
unsigned host_state_size(unsigned limit) {
    if (!core.loaded || core.rejected || core.out) return 0;
    size_t size = core.serialize_size();
    return !core.rejected && size <= limit ? (unsigned)size : 0;
}

int host_save(void *state, unsigned size) {
    return state && size && host_state_size(size) == size &&
           core.serialize(state, size) && !core.rejected;
}

int host_restore(const void *state, unsigned size, const double *mode) {
    if (!state || !size || !mode || host_state_size(size) != size ||
        !core.unserialize(state, size) || core.rejected) return 0;
    // The adapter verified this saved mode. The next callback may be a
    // duplicate with no new geometry or timing announcement.
    struct retro_game_geometry *g = &core.av.geometry;
    g->base_width = (unsigned)mode[0];
    g->base_height = (unsigned)mode[1];
    if (g->base_width > g->max_width) g->max_width = g->base_width;
    if (g->base_height > g->max_height) g->max_height = g->base_height;
    g->aspect_ratio = (float)mode[2];
    core.av.timing.fps = mode[3];
    core.av.timing.sample_rate = mode[4];
    return 1;
}

// Never retain a core pointer across an unserialize or another callback.
static int memory_region(unsigned id, unsigned limit, void **live) {
    if (!core.loaded || core.rejected || core.out ||
        (id != RETRO_MEMORY_SAVE_RAM && id != RETRO_MEMORY_RTC)) return -1;
    size_t size = core.get_memory_size(id);
    if (size > limit || size > INT32_MAX || core.rejected) return -1;
    if (!size) return 0;
    *live = core.get_memory_data(id);
    if (!*live || core.rejected || (uintptr_t)*live > UINTPTR_MAX - size) return -1;
    return (int)size;
}

int host_memory_size(unsigned id, unsigned limit) {
    void *live;
    return memory_region(id, limit, &live);
}

int host_memory(unsigned id, void *bytes, unsigned size, unsigned write) {
    void *live;
    if (!bytes || !size || size > INT32_MAX || memory_region(id, size, &live) != (int)size) return 0;
    if (write) memcpy(live, bytes, size);
    else memcpy(bytes, live, size);
    return 1;
}

int host_reset(void) {
    if (!core.loaded || core.rejected || core.out) return 0;
    core.reset();
    return !core.rejected;
}
