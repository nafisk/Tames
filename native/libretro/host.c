// One synchronous libretro instance per isolated child. Use the pinned API
// declarations for the function pointers, without linking any core at build time.
#include "libretro.h"
#include <dlfcn.h>
#include <stdio.h>
#include <string.h>

#define FUNCTIONS(X) \
    X(api_version) X(get_system_info) X(get_system_av_info) X(init) X(deinit) \
    X(set_environment) X(set_video_refresh) X(set_audio_sample) X(set_audio_sample_batch) \
    X(set_input_poll) X(set_input_state) X(set_controller_port_device) X(get_region) \
    X(load_game) X(load_game_special) X(unload_game) X(run) X(reset) \
    X(serialize_size) X(serialize) X(unserialize) X(get_memory_data) X(get_memory_size) \
    X(cheat_reset) X(cheat_set)

static struct {
    void *library;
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
    case RETRO_ENVIRONMENT_SET_PIXEL_FORMAT:
        if (data && (*(enum retro_pixel_format *)data == RETRO_PIXEL_FORMAT_XRGB8888 ||
                     *(enum retro_pixel_format *)data == RETRO_PIXEL_FORMAT_RGB565)) {
            core.format = *(enum retro_pixel_format *)data;
            return true;
        }
        break;
    case RETRO_ENVIRONMENT_SHUTDOWN:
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

// No output is legal during setup. Input is neutral until a step owns it.
static void video(const void *pixels, unsigned width, unsigned height, size_t pitch) {
    (void)pixels; (void)width; (void)height; (void)pitch;
    core.rejected = true;
}
static void audio(int16_t left, int16_t right) {
    (void)left; (void)right;
    core.rejected = true;
}
static size_t batch(const int16_t *samples, size_t frames) {
    (void)samples; (void)frames;
    core.rejected = true;
    return 0;
}
static void poll(void) {}
static int16_t input(unsigned port, unsigned device, unsigned index, unsigned id) {
    (void)port; (void)device; (void)index; (void)id;
    return 0;
}

unsigned host_abi(void) { return 1; }

void host_close(void) {
    if (core.loaded) core.unload_game();
    if (core.initialized) core.deinit();
    if (core.library) dlclose(core.library);
    memset(&core, 0, sizeof(core));
}

// Fixed-width, zero-terminated key and value records copied before callbacks.
int host_open(const char *path, const char *name, const char *version, const char *extension,
              const char *options, unsigned count) {
    if (core.library || !path || path[0] != '/' || !name || !version || !extension ||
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

    core.library = dlopen(path, RTLD_NOW | RTLD_LOCAL | RTLD_FIRST);
    if (!core.library) goto fail;
#define RESOLVE(name) if (!(core.name = dlsym(core.library, "retro_" #name))) goto fail;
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
    mode[0] = av.geometry.base_width;
    mode[1] = av.geometry.base_height;
    mode[2] = av.geometry.aspect_ratio;
    mode[3] = av.timing.fps;
    mode[4] = av.timing.sample_rate;
    return 1;
}
