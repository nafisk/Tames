// mGBA produces stereo PCM in bursts on the emulator thread. The Mac's
// default output unit pulls from this queue on its own real-time thread.
#include "sound.h"
#include <AudioToolbox/AudioToolbox.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <string.h>

enum { CAPACITY = 8192, MASK = CAPACITY - 1 };
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "The audio thread needs lock-free counters");

static AudioUnit unit;
static int16_t queue[CAPACITY][2];
static _Atomic unsigned head, tail, volume, played;
static unsigned prefill;
static bool primed;  // Owned by the output callback while the unit is running.
static unsigned factor = 1, partial;
static int sum_l, sum_r;

static OSStatus render(void *ctx, AudioUnitRenderActionFlags *flags,
                       const AudioTimeStamp *time, UInt32 bus, UInt32 requested,
                       AudioBufferList *output) {
    (void)ctx; (void)time; (void)bus;
    if (!output || output->mNumberBuffers != 1 || !output->mBuffers[0].mData ||
        requested > output->mBuffers[0].mDataByteSize / 4)
        return kAudio_ParamError;
    int16_t *dst = output->mBuffers[0].mData;
    const unsigned read = atomic_load_explicit(&tail, memory_order_relaxed);
    const unsigned available = atomic_load_explicit(&head, memory_order_acquire) - read;
    const int gain = (int)atomic_load_explicit(&volume, memory_order_relaxed);
    if (available >= prefill) primed = true;
    unsigned count = primed ? (available < requested ? available : requested) : 0;
    for (unsigned i = 0; i < count; ++i) {
        const int16_t *src = queue[(read + i) & MASK];
        dst[2*i] = (int16_t)(src[0] * gain / 100);
        dst[2*i+1] = (int16_t)(src[1] * gain / 100);
    }
    if (count < requested) {
        // Refill after a stall instead of playing a sequence of tiny fragments.
        memset(dst + 2*count, 0, (requested - count) * 4);
        primed = false;
        if (!count) *flags |= kAudioUnitRenderAction_OutputIsSilence;
    }
    atomic_store_explicit(&tail, read + count, memory_order_release);
    atomic_fetch_add_explicit(&played, count, memory_order_relaxed);
    return noErr;
}

unsigned sound_played(void) {
    return atomic_load_explicit(&played, memory_order_relaxed);
}

void sound_speed(unsigned speed) {
    if (factor == speed) return;
    factor = speed == 4 ? 4 : 1;
    partial = 0;
    sum_l = sum_r = 0;
}

void sound_write(const int16_t *stereo, size_t frames) {
    if (!unit) return;
    unsigned write = atomic_load_explicit(&head, memory_order_relaxed);
    unsigned space = CAPACITY - (write - atomic_load_explicit(&tail, memory_order_acquire));
    // A full queue drops excess samples rather than blocking input. At 4x,
    // average consecutive groups of four in each channel. Carry incomplete
    // groups across libretro callbacks, which aren't necessarily frame-aligned.
    for (size_t i = 0; i < frames && space; ++i) {
        sum_l += stereo[2*i];
        sum_r += stereo[2*i+1];
        if (++partial != factor) continue;
        queue[write & MASK][0] = (int16_t)(sum_l / (int)factor);
        queue[write & MASK][1] = (int16_t)(sum_r / (int)factor);
        ++write;
        --space;
        partial = 0;
        sum_l = sum_r = 0;
    }
    atomic_store_explicit(&head, write, memory_order_release);
}

void sound_close(void) {
    if (!unit) return;
    AudioOutputUnitStop(unit);
    AudioUnitUninitialize(unit);
    AudioComponentInstanceDispose(unit);
    unit = NULL;
    head = tail = 0;
    primed = false;
    partial = 0;
    sum_l = sum_r = 0;
}

int sound_set(double sample_rate, unsigned percent) {
    if (!percent) {
        sound_close();
        return 0;
    }
    if (percent > 100 || !(sample_rate >= 8000 && sample_rate <= 96000))
        return kAudio_ParamError;
    volume = percent;
    if (unit) return 0;

    const AudioComponentDescription desc = {
        .componentType = kAudioUnitType_Output,
        .componentSubType = kAudioUnitSubType_DefaultOutput,
        .componentManufacturer = kAudioUnitManufacturer_Apple,
    };
    AudioComponent component = AudioComponentFindNext(NULL, &desc);
    if (!component) return kAudioUnitErr_FailedInitialization;
    OSStatus err = AudioComponentInstanceNew(component, &unit);
    if (err) return err;
    // Let Core Audio convert the core's rate (65,536 Hz on this build) to
    // the current output device's rate without changing the system settings.
    const AudioStreamBasicDescription pcm = {
        .mSampleRate = sample_rate, .mFormatID = kAudioFormatLinearPCM,
        .mFormatFlags = kLinearPCMFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked | kAudioFormatFlagsNativeEndian,
        .mBytesPerPacket = 4, .mFramesPerPacket = 1, .mBytesPerFrame = 4,
        .mChannelsPerFrame = 2, .mBitsPerChannel = 16,
    };
    const AURenderCallbackStruct cb = { .inputProc = render };
    prefill = (unsigned)(sample_rate * .05);
    err = AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat,
                               kAudioUnitScope_Input, 0, &pcm, sizeof pcm);
    if (!err) err = AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback,
                                        kAudioUnitScope_Input, 0, &cb, sizeof cb);
    if (!err) err = AudioUnitInitialize(unit);
    if (!err) err = AudioOutputUnitStart(unit);
    if (err) sound_close();
    return err;
}
