// mGBA produces stereo PCM in bursts on the emulator thread. The Mac's
// default output unit pulls from this queue on its own real-time thread.
#include "sound.h"
#include <AudioToolbox/AudioToolbox.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <sched.h>
#include <string.h>

enum { CAPACITY = 8192, MASK = CAPACITY - 1 };
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "The audio thread needs lock-free counters");

static AudioUnit unit;
static unsigned sink;
static double rate;
static int16_t queue[CAPACITY][2];
static _Atomic unsigned head, tail, volume, played;
static _Atomic unsigned underruns, first;
static _Atomic unsigned stream = 1, callbacks;
static unsigned drops, rendered;
static unsigned prefill;
static bool primed;  // Owned by the output callback while the unit is running.
static unsigned factor = 1, partial;
static int sum_l, sum_r;
enum { PPM = 1000000, LIMIT = 250 };
static bool adaptive, have_prior;
static unsigned phase, saturation, initial_played;
static double filtered;
static int correction, prior_l, prior_r;

// One consumer per stream. Offline reads exercise exactly the same gain,
// prefill and underflow rules as the real-time device.
static unsigned pull(int16_t *dst, unsigned requested) {
    const unsigned read = atomic_load_explicit(&tail, memory_order_relaxed);
    const unsigned available = atomic_load_explicit(&head, memory_order_acquire) - read;
    const int gain = (int)atomic_load_explicit(&volume, memory_order_relaxed);
    bool waiting = !atomic_load_explicit(&first, memory_order_relaxed);
    if (available >= prefill) primed = true;
    unsigned count = primed ? (available < requested ? available : requested) : 0;
    for (unsigned i = 0; i < count; ++i) {
        const int16_t *src = queue[(read + i) & MASK];
        dst[2*i] = (int16_t)(src[0] * gain / 100);
        dst[2*i+1] = (int16_t)(src[1] * gain / 100);
        if (waiting && (dst[2*i] || dst[2*i+1])) {
            atomic_store_explicit(&first, rendered + i + 1, memory_order_relaxed);
            waiting = false;
        }
    }
    if (count < requested) {
        // Refill after a stall instead of playing a sequence of tiny fragments.
        memset(dst + 2*count, 0, (requested - count) * 4);
        if (primed) atomic_fetch_add_explicit(&underruns, 1, memory_order_relaxed);
        primed = false;
    }
    atomic_store_explicit(&tail, read + count, memory_order_release);
    atomic_fetch_add_explicit(&played, count, memory_order_relaxed);
    rendered += requested;
    return count;
}

static OSStatus render(void *ctx, AudioUnitRenderActionFlags *flags,
                       const AudioTimeStamp *time, UInt32 bus, UInt32 requested,
                       AudioBufferList *output) {
    (void)time; (void)bus;
    if (!output || output->mNumberBuffers != 1 || !output->mBuffers[0].mData ||
        requested > output->mBuffers[0].mDataByteSize / 4)
        return kAudio_ParamError;
    // No waiting or allocation in the output callback. A retired callback
    // must not consume a single pair from its successor.
    atomic_fetch_add(&callbacks, 1);
    unsigned token = (unsigned)(uintptr_t)ctx;
    unsigned count = token == atomic_load(&stream) ? pull(output->mBuffers[0].mData, requested) : 0;
    if (token != atomic_load(&stream)) {
        memset(output->mBuffers[0].mData, 0, (size_t)requested * 4);
        count = 0;
    }
    if (!count && flags)
        *flags |= kAudioUnitRenderAction_OutputIsSilence;
    atomic_fetch_sub(&callbacks, 1);
    return noErr;
}

unsigned sound_read(int16_t *stereo, unsigned frames) {
    if (!stereo || frames > CAPACITY) return 0;
    if (sink == SOUND_OFFLINE) return pull(stereo, frames);
    memset(stereo, 0, (size_t)frames * 4);
    return 0;
}

unsigned sound_depth(void) {
    return atomic_load_explicit(&head, memory_order_relaxed) -
           atomic_load_explicit(&tail, memory_order_acquire);
}
unsigned sound_drops(void) { return drops; }
unsigned sound_underruns(void) { return atomic_load_explicit(&underruns, memory_order_relaxed); }
unsigned sound_first(void) { return atomic_load_explicit(&first, memory_order_relaxed); }

unsigned sound_played(void) {
    return atomic_load_explicit(&played, memory_order_relaxed);
}

void sound_drift(int enabled) {
    adaptive = enabled != 0;
    phase = saturation = 0;
    correction = 0;
    filtered = prefill;
    initial_played = sound_played();
    have_prior = false;
}

int sound_correction(void) { return correction; }
unsigned sound_saturation(void) { return saturation; }

unsigned sound_room(void) {
    if (sink == SOUND_SILENT) return UINT32_MAX;
    unsigned free_frames = CAPACITY - sound_depth();
    // Reserve the worst possible expansion including fractional carry.
    if (adaptive) free_frames = (unsigned)((uint64_t)free_frames * PPM / (PPM + LIMIT));
    unsigned inputs = free_frames * factor;
    return inputs > partial ? inputs - partial : 0;
}

static void track_depth(unsigned depth, size_t frames) {
    if (!adaptive || sound_played() == initial_played) return;
    double midpoint = depth + (double)frames / (2 * factor);
    filtered += .02 * (midpoint - filtered);
    double adjust = (prefill - filtered) * 50000.0 / rate;
    if (adjust < -LIMIT || adjust > LIMIT) ++saturation;
    correction = adjust < -LIMIT ? -LIMIT : adjust > LIMIT ? LIMIT : (int)adjust;
}

void sound_speed(unsigned speed) {
    unsigned next = speed == 4 ? 4 : 1;
    if (factor == next) return;
    bool restore_drift = adaptive;
    unsigned previous = sink, gain = volume;
    sound_close();
    if (previous != SOUND_SILENT) sound_configure(previous, rate, gain);
    factor = next;
    sound_drift(restore_drift);
}

void sound_write(const int16_t *stereo, size_t frames) {
    if (sink == SOUND_SILENT || !stereo) return;
    unsigned write = atomic_load_explicit(&head, memory_order_relaxed);
    unsigned space = CAPACITY - (write - atomic_load_explicit(&tail, memory_order_acquire));
    track_depth(CAPACITY - space, frames);
    const unsigned stride = PPM + correction;
    // A full queue drops excess samples rather than blocking input. At 4x,
    // average consecutive groups of four in each channel. Carry incomplete
    // groups across libretro callbacks, which aren't necessarily frame-aligned.
    for (size_t i = 0; i < frames; ++i) {
        sum_l += stereo[2*i];
        sum_r += stereo[2*i+1];
        if (++partial != factor) continue;
        int left = sum_l / (int)factor, right = sum_r / (int)factor;
        if (!have_prior) {
            prior_l = left;
            prior_r = right;
            have_prior = true;
        }
        // Both channels cross an output boundary together. Interpolate
        // between adjacent pairs, including across producer bursts.
        phase += stride;
        while (phase >= PPM) {
            phase -= PPM;
            if (!space) { ++drops; continue; }
            int16_t *out = queue[write++ & MASK];
            --space;
            double mix = (double)phase / stride;
            out[0] = (int16_t)(left + (prior_l - left) * mix);
            out[1] = (int16_t)(right + (prior_r - right) * mix);
        }
        prior_l = left;
        prior_r = right;
        partial = 0;
        sum_l = sum_r = 0;
    }
    atomic_store_explicit(&head, write, memory_order_release);
}

int sound_submit(const int16_t *stereo, unsigned bytes) {
    if (!stereo || bytes % 4 || bytes > CAPACITY * 4) return kAudio_ParamError;
    sound_write(stereo, bytes / 4);
    return 0;
}

void sound_close(void) {
    atomic_fetch_add(&stream, 1);
    if (unit) {
        AudioOutputUnitStop(unit);
        AudioUnitUninitialize(unit);
        AudioComponentInstanceDispose(unit);
        unit = NULL;
    }
    while (atomic_load(&callbacks)) sched_yield();
    sink = SOUND_SILENT;
    head = tail = 0;
    primed = false;
    factor = 1;
    partial = 0;
    sum_l = sum_r = 0;
    sound_drift(0);
}

int sound_set(double sample_rate, unsigned percent) {
    return sound_configure(SOUND_DEVICE, sample_rate, percent);
}

int sound_start(unsigned kind, double sample_rate, unsigned percent, unsigned speed) {
    if (speed != 1 && speed != 4) return kAudio_ParamError;
    sound_close();
    int result = sound_configure(kind, sample_rate, percent);
    if (!result) factor = speed;
    return result;
}

int sound_configure(unsigned kind, double sample_rate, unsigned percent) {
    if (kind > SOUND_DEVICE || percent > 100) return kAudio_ParamError;
    if (!percent || kind == SOUND_SILENT) {
        sound_close();
        return 0;
    }
    if (!(sample_rate >= 8000 && sample_rate <= 192000))
        return kAudio_ParamError;
    volume = percent;
    if (sink == kind && rate == sample_rate) return 0;
    sound_close();
    rate = sample_rate;
    prefill = (unsigned)(sample_rate * .05);
    if (prefill > CAPACITY / 2) prefill = CAPACITY / 2;
    sound_drift(kind == SOUND_DEVICE);
    drops = rendered = first = underruns = 0;
    if (kind == SOUND_OFFLINE) {
        sink = kind;
        return 0;
    }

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
    const AURenderCallbackStruct cb = { .inputProc = render,
        .inputProcRefCon = (void *)(uintptr_t)atomic_load(&stream) };
    err = AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat,
                               kAudioUnitScope_Input, 0, &pcm, sizeof pcm);
    if (!err) err = AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback,
                                        kAudioUnitScope_Input, 0, &cb, sizeof cb);
    if (!err) err = AudioUnitInitialize(unit);
    if (!err) err = AudioOutputUnitStart(unit);
    if (err) sound_close();
    else sink = kind;
    return err;
}
