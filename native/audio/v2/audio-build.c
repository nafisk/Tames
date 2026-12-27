#include "sound.h"
#include <string.h>

// Keep build metadata out of the standalone PCM harness.
int sound_build(uint8_t *dst, unsigned capacity) {
    static const char inputs[] = TAMES_AUDIO_INPUTS;
    _Static_assert(sizeof inputs == 65, "Expected a SHA-256 hex digest");
    if (!dst || capacity < sizeof inputs) return 0;
    memcpy(dst, inputs, sizeof inputs);
    return SOUND_ABI;
}
