#include <stdint.h>
#include <string.h>
#include "libretro.h"
#include "build-info.h"

extern const uint32_t GBSavestateMagic, GBSavestateVersion;
extern int tames_gb_models(void);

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
