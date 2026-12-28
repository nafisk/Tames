#include "sound.h"
#include <math.h>
#ifdef __linux__
#include <SDL2/SDL_audio.h>
#include <time.h>
enum { kAudio_ParamError = -50 };
#else
#include <AudioToolbox/AudioToolbox.h>
#include <CoreAudio/CoreAudio.h>
#import <Foundation/NSProcessInfo.h>
#include <Block.h>
#include <dispatch/dispatch.h>
#include <dlfcn.h>
#include <mach/mach_time.h>
#include <pthread.h>
#include <pthread/qos.h>
#endif
#include <stdatomic.h>
#include <stdbool.h>
#include <sched.h>
#include <string.h>

enum { CAPACITY = 16384, MASK = CAPACITY - 1 };
_Static_assert((CAPACITY & MASK) == 0, "Ring capacity must be a power of two");
_Static_assert(ATOMIC_INT_LOCK_FREE == 2, "The audio thread needs lock-free counters");

#ifdef __linux__
static SDL_AudioDeviceID device;
#else
static AudioUnit unit;
static pthread_override_t producer_qos;
static id playback_activity;
#endif
static unsigned sink;
static double rate;
static int16_t queue[CAPACITY][2];
unsigned sound_capacity(void) { return CAPACITY; }
unsigned sound_capacity_bytes(void) { return sizeof queue; }
static _Atomic unsigned head, tail, volume, played;
static _Atomic unsigned underruns, first;
// Single callback writer per stream. Diagnostics never allocate or wait.
static _Atomic unsigned largest_pull, minimum_depth, shortage_request, shortage_available;
#ifndef __linux__
static _Atomic unsigned stream = 1, callbacks;
static unsigned device_stream;
static dispatch_queue_t changes;
static void *listener_image;
static AudioObjectPropertyListenerBlock listener;
static const AudioObjectPropertyAddress default_output = {
    kAudioHardwarePropertyDefaultOutputDevice,
    kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
};
#endif
static unsigned drops, rendered;
static unsigned prefill, target;
static bool primed;  // Owned by the output callback while the unit is running.
static unsigned factor = 1, partial;
static int sum_l, sum_r;
enum { PPM = 1000000, LIMIT = 250 };
static bool adaptive, have_prior;
static unsigned phase, saturation, initial_played;
static double filtered;
static int correction, prior_l, prior_r;

// The controller and game runner each load their own copy in separate processes.
// Publish sequence, gain and cue in one lock-free store. Only the callback moves
// the playhead. Diagnostics are read by the producer while it owns the sequence.
_Static_assert(ATOMIC_LLONG_LOCK_FREE == 2, "Menu commands must be lock-free");
enum { MENU_HZ = 48000, MENU_MS = MENU_HZ / 1000 };
static const unsigned lengths[] = {0, 18*MENU_MS, 35*MENU_MS, 24*MENU_MS, 44*MENU_MS};
static int16_t cues[5][44*MENU_MS];
static _Atomic unsigned menu, observed, finished;
static _Atomic uint64_t command, onset_ns, last_ns;
static uint64_t active_command, offline_frames;
static unsigned cursor;
// Keep user settings in percent. Squaring gives the low end finer control
// without rounding 1-9% down to silence before applying it to PCM.
static int scale_sample(int sample, int percent) {
    return sample * percent * percent / 10000;
}

// Original 6/8 title theme. Render on the menu worker before opening the
// device. The callback only mixes signed samples and advances the playhead.
enum { STEP = 225 * MENU_MS, LOOP = 16 * 6 * STEP };
static int16_t theme[LOOP];
static unsigned playhead;
static _Atomic unsigned music_volume;

static void note(unsigned start, unsigned steps, int key, int level, bool pulse) {
    const double pitch = 440 * exp2((key - 69) / 12.0) / MENU_HZ;
    const unsigned length = steps * STEP;
    double phase = 0;
    for (unsigned i = 0; i < length; ++i) {
        const double tail = 1 - (double)i / length;
        const double envelope = fmin(1, i / (8.0 * MENU_MS)) * tail * tail;
        const double triangle = 1 - 4 * fabs(phase - .5);
        const double wave = pulse ? (phase < .25 ? .75 : -.25) : triangle;
        theme[start * STEP + i] += (int16_t)(level * envelope * wave);
        phase += pitch;
        if (phase >= 1) phase -= 1;
    }
}

static void render_theme(void) {
    // Bass, three harp notes, then a pair of melody notes (zero is a rest).
    static const unsigned char bars[][6] = {
        {38,57,62,66,  0,69}, {45,57,61,64, 76,73},
        {47,59,62,66, 74,69}, {43,59,62,67, 71, 0},
        {40,55,59,64, 67,71}, {42,57,62,66, 69,66},
        {43,55,59,62, 64,67}, {45,57,61,64, 69, 0},
        {47,54,59,62, 78,76}, {42,57,61,66, 73,69},
        {43,55,59,62, 71,74}, {38,54,57,62, 69, 0},
        {40,55,59,64, 67,64}, {45,57,61,64, 73,71},
        {38,57,62,66, 74, 0}, {45,57,62,64,  0, 0}
    };
    memset(theme, 0, sizeof theme);
    for (unsigned bar = 0; bar < sizeof bars / sizeof *bars; ++bar) {
        const unsigned char *b = bars[bar];
        unsigned at = bar * 6;
        note(at, 6, b[0], 1400, false);
        note(at + 1, 2, b[1], 650, false);
        note(at + 2, 2, b[2], 650, false);
        note(at + 4, 2, b[3], 650, false);
        if (b[4]) note(at, b[5] ? 3 : 6, b[4], 1350, true);
        if (b[5]) note(at + 3, 3, b[5], 1100, true);
    }
}

void sound_menu_music(unsigned percent) {
    music_volume = percent <= 100 ? percent : 0;
}

#ifdef __linux__
static uint64_t device_ns(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return (uint64_t)t.tv_sec * 1000000000ULL + t.tv_nsec;
}
#else
static double ns_per_tick;

static uint64_t device_ns(void) {
    return (uint64_t)(mach_absolute_time() * ns_per_tick);
}

#endif

double sound_menu_now(void) {
    return sink == SOUND_OFFLINE ? (double)offline_frames / MENU_MS : device_ns() / 1e6;
}

int sound_menu_start(unsigned kind) {
    if (kind != SOUND_OFFLINE && kind != SOUND_DEVICE) return kAudio_ParamError;
    sound_close();
#ifndef __linux__
    mach_timebase_info_data_t timebase;
    mach_timebase_info(&timebase);
    ns_per_tick = (double)timebase.numer / timebase.denom;
#endif
    music_volume = playhead = 0;
    render_theme();
    // Four brief, original button sounds. Generate the tapered sweeps once
    // outside the callback, with a softer start than a full-scale impulse.
    const double hz[] = {0, 910, 760, 810, 204};
    const double sweep[] = {0, 180, 640, -390, -74};
    for (unsigned cue = 1; cue <= 4; ++cue) {
        for (unsigned i = 0; i < lengths[cue]; ++i) {
            double t = (double)i / lengths[cue];
            double phase = 6.283185307179586 * (hz[cue] + sweep[cue]*t*.5) * i / MENU_HZ;
            double envelope = fmin(1, .08 + i / 48.0) * (1 - t) * (1 - t);
            cues[cue][i] = (int16_t)(10000 * envelope * cos(phase));
        }
    }
    int error = sound_configure(kind, MENU_HZ, 100);
    if (error) return error;
    sound_drift(0);
    offline_frames = active_command = cursor = 0;
    command = observed = finished = 0;
    menu = 1;
    return 0;
}

int sound_menu_command(unsigned sequence, unsigned cue, unsigned percent) {
    if (!menu || sequence <= (command >> 16) || cue > 4 || percent > 100 ||
        (cue && sound_device_changed()))
        return kAudio_ParamError;
    command = ((uint64_t)sequence << 16) | (percent << 8) | (percent ? cue : 0);
    return 0;
}

int sound_menu_trace(unsigned sequence, double *times, unsigned bytes) {
    if (!menu || !times || bytes != 2*sizeof(double) || !sequence ||
        (command >> 16) != sequence || observed != sequence) return 0;
    int status = finished == sequence ? 2 : 1;
    double pair[] = {onset_ns / 1e6, last_ns / 1e6};
    memcpy(times, pair, sizeof pair);
    return status;
}

static unsigned menu_pull(int16_t *dst, unsigned frames, uint64_t now) {
    uint64_t next = command;
    if (next != active_command) {
        active_command = next;
        cursor = 0;
    }
    unsigned cue = next & 255, gain = (next >> 8) & 255, seq = next >> 16;
    unsigned count = lengths[cue] - cursor;
    if (count > frames) count = frames;
    unsigned first_at = count, last_at = 0;
    for (unsigned i = 0; i < count; ++i) {
        int sample = scale_sample(cues[cue][cursor++], gain);
        dst[2*i] = dst[2*i+1] = (int16_t)sample;
        if (sample) {
            if (first_at == count) first_at = i;
            last_at = i;
        }
    }
    memset(dst + 2*count, 0, (size_t)(frames-count)*4);
    const unsigned music = music_volume;
    if (music) {
        for (unsigned i = 0; i < frames; ++i) {
            dst[2*i] += scale_sample(theme[playhead], music);
            dst[2*i+1] = dst[2*i];
            if (++playhead == LOOP) playhead = 0;
        }
    }
    if (next != command || music != music_volume) {
        memset(dst, 0, (size_t)frames*4);
        return 0;
    }
    if (first_at < count) {
        if (observed != seq) onset_ns = now + first_at * 1000000ULL / MENU_MS;
        last_ns = now + last_at * 1000000ULL / MENU_MS;
        observed = seq;
    }
    if (count && cursor == lengths[cue]) finished = seq;
    return music ? frames : count;
}

#ifdef __linux__
unsigned sound_device_changed(void) {
    return device && SDL_GetAudioDeviceStatus(device) == SDL_AUDIO_STOPPED;
}
#else
// The captured token belongs to exactly one output. A delayed notification
// cannot retire a replacement. Only the producer reopens the device.
static void invalidate_device(unsigned token) {
    unsigned expected = token;
    atomic_compare_exchange_strong(&stream, &expected, token + 1);
}

unsigned sound_device_changed(void) {
    return sink == SOUND_DEVICE && device_stream != atomic_load(&stream);
}

static void unwatch_output(void) {
    if (!changes) return;
    if (listener) {
        // A failed removal can leave a callback registered. Keep its queue,
        // token and code alive. The next close or explicit retry tries again.
        if (AudioObjectRemovePropertyListenerBlock(kAudioObjectSystemObject, &default_output,
                                                   changes, listener)) return;
        dispatch_sync(changes, ^{}); // drain notifications before the library unloads
        Block_release(listener);
        listener = NULL;
    }
    dispatch_release(changes);
    changes = NULL;
    dlclose(listener_image);
    listener_image = NULL;
}

static OSStatus select_output(void) {
    if (changes) return kAudioUnitErr_FailedInitialization;
    // Hold one additional reference while Core Audio can call into this
    // image. NOLOAD ensures a rebuild on disk cannot load another library.
    Dl_info info;
    if (!dladdr((const void *)invalidate_device, &info)) return kAudioUnitErr_FailedInitialization;
    listener_image = dlopen(info.dli_fname, RTLD_NOLOAD | RTLD_LOCAL | RTLD_NOW);
    if (!listener_image) return kAudioUnitErr_FailedInitialization;
    const unsigned token = device_stream = atomic_load(&stream);
    changes = dispatch_queue_create("tames.output", DISPATCH_QUEUE_SERIAL);
    if (!changes) {
        dlclose(listener_image);
        listener_image = NULL;
        return kAudioUnitErr_FailedInitialization;
    }
    AudioObjectPropertyListenerBlock change = Block_copy(^(UInt32 n, const AudioObjectPropertyAddress *p) {
        for (UInt32 i = 0; i < n; ++i)
            if (p[i].mSelector == default_output.mSelector) invalidate_device(token);
    });
    OSStatus err = AudioObjectAddPropertyListenerBlock(kAudioObjectSystemObject,
                                                      &default_output, changes, change);
    if (err) {
        Block_release(change);
        return err;
    }
    listener = change;
    // Bind this unit to one device. Automatic rerouting could send queued
    // samples to a new device before its notification reaches the runner.
    AudioDeviceID device = kAudioObjectUnknown;
    UInt32 bytes = sizeof device;
    err = AudioObjectGetPropertyData(kAudioObjectSystemObject, &default_output,
                                     0, NULL, &bytes, &device);
    if (err) return err;
    if (bytes != sizeof device || device == kAudioObjectUnknown)
        return kAudioUnitErr_FailedInitialization;
    return AudioUnitSetProperty(unit, kAudioOutputUnitProperty_CurrentDevice,
                                kAudioUnitScope_Global, 0, &device, sizeof device);
}

#endif

// One consumer per stream. Offline reads exercise exactly the same gain,
// prefill and underflow rules as the real-time device.
static unsigned pull(int16_t *dst, unsigned requested) {
    const unsigned read = atomic_load_explicit(&tail, memory_order_relaxed);
    const unsigned available = atomic_load_explicit(&head, memory_order_acquire) - read;
    const int gain = (int)atomic_load_explicit(&volume, memory_order_relaxed);
    bool waiting = !atomic_load_explicit(&first, memory_order_relaxed);
    if (available >= prefill) primed = true;
    unsigned count = primed ? (available < requested ? available : requested) : 0;
    if (requested > atomic_load_explicit(&largest_pull, memory_order_relaxed))
        atomic_store_explicit(&largest_pull, requested, memory_order_relaxed);
    if (primed && available - count < atomic_load_explicit(&minimum_depth, memory_order_relaxed))
        atomic_store_explicit(&minimum_depth, available - count, memory_order_relaxed);
    for (unsigned i = 0; i < count; ++i) {
        const int16_t *src = queue[(read + i) & MASK];
        dst[2*i] = scale_sample(src[0], gain);
        dst[2*i+1] = scale_sample(src[1], gain);
        if (waiting && (dst[2*i] || dst[2*i+1])) {
            atomic_store_explicit(&first, rendered + i + 1, memory_order_relaxed);
            waiting = false;
        }
    }
    if (count < requested) {
        // Refill after a stall instead of playing a sequence of tiny fragments.
        memset(dst + 2*count, 0, (requested - count) * 4);
        if (primed) {
            atomic_store_explicit(&shortage_request, requested, memory_order_relaxed);
            atomic_store_explicit(&shortage_available, available, memory_order_relaxed);
            atomic_fetch_add_explicit(&underruns, 1, memory_order_relaxed);
        }
        primed = false;
    }
    atomic_store_explicit(&tail, read + count, memory_order_release);
    atomic_fetch_add_explicit(&played, count, memory_order_relaxed);
    rendered += requested;
    return count;
}

#ifdef __linux__
static void render(void *ctx, Uint8 *bytes, int length) {
    (void)ctx;
    unsigned frames = (unsigned)length / 4;
    if (menu) menu_pull((int16_t *)bytes, frames, device_ns());
    else pull((int16_t *)bytes, frames);
}
#else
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
    unsigned count = 0;
    if (token == atomic_load(&stream)) {
        int16_t *dst = output->mBuffers[0].mData;
        count = menu ? menu_pull(dst, requested, device_ns()) : pull(dst, requested);
    }
    if (token != atomic_load(&stream)) {
        memset(output->mBuffers[0].mData, 0, (size_t)requested * 4);
        count = 0;
    }
    if (!count && flags)
        *flags |= kAudioUnitRenderAction_OutputIsSilence;
    atomic_fetch_sub(&callbacks, 1);
    return noErr;
}

#endif

unsigned sound_read(int16_t *stereo, unsigned frames) {
    if (!stereo || frames > CAPACITY) return 0;
    if (sink == SOUND_OFFLINE && menu) {
        uint64_t now = offline_frames * 1000000ULL / MENU_MS;
        offline_frames += frames;
        return menu_pull(stereo, frames, now);
    }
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
unsigned sound_largest_pull(void) { return largest_pull; }
unsigned sound_minimum_depth(void) { return minimum_depth; }
unsigned sound_shortage_request(void) { return shortage_request; }
unsigned sound_shortage_available(void) { return shortage_available; }

unsigned sound_played(void) {
    return atomic_load_explicit(&played, memory_order_relaxed);
}

void sound_drift(int enabled) {
    adaptive = enabled != 0;
    // Keep 50 ms startup, then allow another 25 ms for scheduler jitter.
    target = prefill + prefill / 2;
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
    // Four submissions at 4x must have the same combined weight as one at 1x.
    const double weight = factor == 4 ? 1.0 - pow(.98, .25) : .02;
    filtered += weight * (midpoint - filtered);
    double adjust = (target - filtered) * 50000.0 / rate;
    if (adjust < -LIMIT || adjust > LIMIT) ++saturation;
    correction = adjust < -LIMIT ? -LIMIT : adjust > LIMIT ? LIMIT : (int)adjust;
}

void sound_speed(unsigned speed) {
    unsigned next = speed == 4 ? 4 : 1;
    if (factor == next) return;
    bool restore_drift = adaptive;
    sound_start(sink, rate, volume, next);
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
    if (!stereo || bytes % 4 || bytes > sizeof queue || menu || sound_device_changed())
        return kAudio_ParamError;
    sound_write(stereo, bytes / 4);
    return 0;
}

void sound_close(void) {
#ifdef __linux__
    if (device) {
        // Close waits for the callback before the producer resets the queue.
        SDL_CloseAudioDevice(device);
        SDL_AudioQuit();
        device = 0;
    }
#else
    if (playback_activity) {
        @autoreleasepool {
            [[NSProcessInfo processInfo] endActivity:playback_activity];
            [playback_activity release];
            playback_activity = nil;
        }
    }
    if (producer_qos) {
        pthread_override_qos_class_end_np(producer_qos);
        producer_qos = NULL;
    }
    atomic_fetch_add(&stream, 1);
    unwatch_output();
    if (unit) {
        AudioOutputUnitStop(unit);
        AudioUnitUninitialize(unit);
        AudioComponentInstanceDispose(unit);
        unit = NULL;
    }
    while (atomic_load(&callbacks)) sched_yield();
#endif
    menu = 0;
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
#ifndef __linux__
    // The callback depends on the runner waking in time to supply its next burst.
    // Keep the override on the producer only. If unavailable, playback still works.
    if (!result && sink == SOUND_DEVICE) {
        producer_qos = pthread_override_qos_class_start_np(pthread_self(), QOS_CLASS_USER_INTERACTIVE, 0);
        // The runner uses timers even during silent scenes. Ask for precise
        // wakeups while playing, without keeping an idle Mac awake.
        @autoreleasepool {
            NSActivityOptions options = NSActivityUserInitiatedAllowingIdleSystemSleep | NSActivityLatencyCritical;
            playback_activity = [[[NSProcessInfo processInfo] beginActivityWithOptions:options
                                      reason:@"Supplying live game audio"] retain];
        }
    }
#endif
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
    sound_drift(kind == SOUND_DEVICE);
    drops = rendered = first = underruns = 0;
    largest_pull = shortage_request = shortage_available = 0;
    minimum_depth = CAPACITY;
    if (kind == SOUND_OFFLINE) {
        sink = kind;
        return 0;
    }

#ifdef __linux__
    // SDL converts from the exact core rate to the default device format.
    if (SDL_AudioInit(NULL)) return -1;
    SDL_AudioSpec spec = {.freq = (int)sample_rate, .format = AUDIO_S16SYS,
                          .channels = 2, .samples = 512, .callback = render};
    device = SDL_OpenAudioDevice(NULL, 0, &spec, NULL, 0);
    if (!device) {
        SDL_AudioQuit();
        return -1;
    }
    sink = kind;
    SDL_PauseAudioDevice(device, 0);
    return 0;
#else
    const AudioComponentDescription desc = {
        .componentType = kAudioUnitType_Output,
        .componentSubType = kAudioUnitSubType_HALOutput,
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
    err = select_output();
    const AURenderCallbackStruct cb = { .inputProc = render,
        .inputProcRefCon = (void *)(uintptr_t)device_stream };
    if (!err) err = AudioUnitSetProperty(unit, kAudioUnitProperty_StreamFormat,
                               kAudioUnitScope_Input, 0, &pcm, sizeof pcm);
    if (!err) err = AudioUnitSetProperty(unit, kAudioUnitProperty_SetRenderCallback,
                                        kAudioUnitScope_Input, 0, &cb, sizeof cb);
    if (!err) err = AudioUnitInitialize(unit);
    if (!err) err = AudioOutputUnitStart(unit);
    if (err) sound_close();
    else sink = kind;
    return err;
#endif
}
