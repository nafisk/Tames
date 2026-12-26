// Stress the real callback using in-memory audio buffers, without a device.
#include <CoreAudio/CoreAudio.h>
#include <stdbool.h>
static bool removal_fails;
static OSStatus test_remove(AudioObjectID object, const AudioObjectPropertyAddress *address,
                            dispatch_queue_t work, AudioObjectPropertyListenerBlock handler) {
    if (removal_fails) return kAudioHardwareUnspecifiedError;
    return AudioObjectRemovePropertyListenerBlock(object, address, work, handler);
}
#define AudioObjectRemovePropertyListenerBlock test_remove
#include "sound.c"
#undef AudioObjectRemovePropertyListenerBlock
#include <assert.h>
#include <limits.h>
#include <stdio.h>

static void check_rate(double hz) {
    int16_t markers[CAPACITY * 2] = {0}, samples[CAPACITY * 2];
    assert(!sound_configure(SOUND_OFFLINE, hz, 100));
    const unsigned warm = (unsigned)(hz * .05);
    assert(prefill == warm && !sound_depth() && !sound_first());
    markers[6] = INT16_MIN;
    markers[7] = INT16_MAX;
    markers[12] = 201;
    markers[13] = -91;
    sound_write(markers, warm - 1);
    assert(sound_read(samples, 12) == 0 && sound_depth() == warm - 1);
    assert(!sound_underruns() && !sound_first());
    sound_write(markers + 2 * (warm - 1), 1);
    assert(sound_read(samples, warm) == warm && !sound_depth());
    assert(!memcmp(samples, markers, warm * 4) && sound_first() == 16);
    memset(markers, 0, sizeof markers);
    sound_write(markers, warm);
    assert(sound_read(samples, warm) == warm && !sound_underruns());
    assert(!sound_read(samples, 256) && sound_underruns() == 1);
    assert(sound_largest_pull() == warm && !sound_minimum_depth());
    assert(sound_shortage_request() == 256 && !sound_shortage_available());
    assert(!sound_read(samples, 256) && sound_underruns() == 1);
    sound_write(markers, CAPACITY);
    sound_write(markers, 13);
    assert(sound_depth() == CAPACITY && sound_drops() == 13);
    sound_close();
    memset(samples, 1, sizeof samples);
    sound_write(markers, 512);
    assert(!sound_read(samples, 512) && !memcmp(samples, markers, 512 * 4));
    assert(!sound_depth() && sound_underruns() == 1 && sound_drops() == 13);
}

enum trial { BASELINE, OLD_TARGET, LIVE_TARGET, HALF_RING, DEVICE_QUANTUM };

static void drift_test(int ppm, bool irregular, enum trial mode) {
    const bool jitter = mode != BASELINE;
    const bool large = mode == HALF_RING || mode == DEVICE_QUANTUM;
    const bool control = mode == OLD_TARGET || mode == HALF_RING;
    const char *pattern = large ? "699-700" : irregular ? "irregular" : "fixed";
    enum { HZ = 65536, SECONDS = 1800, CLOCK = 16777216, STEP = 280896 };
    const unsigned sizes[] = {64, 384, 192, 512, 256, 96, 288};
    int16_t input[2 * 1100], output[2 * 700];
    for (int i = 0; i < 1100; ++i) {
        input[i*2] = 10 + i;
        input[i*2+1] = -input[i*2];
    }
    assert(!sound_configure(SOUND_OFFLINE, HZ, 100));
    sound_drift(1);
    assert(CAPACITY == 8192 && prefill == 3276 && target == 4914);
    if (mode == BASELINE || mode == OLD_TARGET) target = prefill;
    if (mode == HALF_RING) target = CAPACITY / 2;
    unsigned steps = 0, generated = 0, pulled = 0, calls = 0;
    unsigned high = 0, low = CAPACITY, startup_caps = 0;
    double device_hz = HZ * (1.0 + (double)ppm / PPM);
    bool started = false;
    while (true) {
        // Deadlines derive only from the two independent clocks. Neither
        // the correction nor the buffer level can change the step count.
        const uint64_t cycles = (uint64_t)(steps + 1) * STEP;
        const unsigned count = large ? 699 + (calls % 7 == 6) : irregular ? sizes[calls % 7] : 256;
        const double device_time = (pulled + count) / device_hz;
        double production = (double)cycles / CLOCK;
        // Every five minutes prevent writes for 50 or 60 ms. Keep the device
        // pulling throughout. All delayed frames still have to fit.
        if (jitter && production >= 300 && production < SECONDS) {
            double resume = ((unsigned)production / 300) * 300 + (large ? .060 : .050);
            if (production < resume) production = resume;
        }
        if (production <= device_time) {
            if (cycles > (uint64_t)SECONDS * CLOCK) break;
            unsigned due = (unsigned)(cycles / (CLOCK / HZ));
            assert(due - generated <= 1100 && sound_room() >= due - generated);
            sound_write(input, due - generated);
            generated = due;
            ++steps;
            if (sound_depth() > high) high = sound_depth();
            assert(sound_correction() >= -250 && sound_correction() <= 250);
            if (production <= (jitter ? 180 : 60)) startup_caps = sound_saturation();
        } else {
            if (device_time > SECONDS) break;
            unsigned read = sound_read(output, count);
            if (!started && read) {
                assert(sound_first() == pulled + 1);
                assert(device_time >= .049 && device_time < .080);
                started = true;
            }
            if (started) {
                if (control && read < count) {
                    assert(sound_underruns() == 1 && !sound_drops());
                    assert(sound_shortage_available() == read && sound_shortage_request() == count);
                    printf("%.1f ms control %+d ppm %s ran short at %.4fs, had %u of %u pairs\n",
                        target * 1000.0 / HZ, ppm, pattern, device_time, read, count);
                    sound_close();
                    return;
                }
                assert(read == count);
                if (sound_depth() < low) low = sound_depth();
                for (unsigned i = 0; i < read; ++i)
                    assert(output[i*2] > 0 && output[i*2] == -output[i*2+1]);
            }
            ++calls;
            pulled += count;
        }
    }
    assert(!control && "jitter must expose the low-water failure");
    assert(steps == (uint64_t)SECONDS * CLOCK / STEP);
    assert(started && low && high < CAPACITY);
    assert(sound_minimum_depth() == low && sound_largest_pull() == (large ? 700 : irregular ? 512 : 256));
    assert(sound_underruns() == 0 && sound_drops() == 0);
    // The first callback can drain an entire quantum right after prefill.
    // The correction may hit its cap while settling, never in steady state.
    assert(sound_saturation() == startup_caps);
    assert(sound_correction() >= ppm - 15 && sound_correction() <= ppm + 15);
    printf("1800s %+d ppm %s %s, %u game frames, depth %u..%u, %u startup caps, "
        "correction %+d ppm, zero gaps/drops\n", ppm, pattern, jitter ? "jitter" : "baseline",
        steps, low, high, startup_caps, sound_correction());
    sound_speed(4);
    assert(!sound_depth() && !sound_correction() && !phase && !have_prior);
    sound_close();
}

static void capacity_test(void) {
    int16_t input[2 * 1100] = {0};
    assert(!sound_configure(SOUND_OFFLINE, 65536, 100));
    sound_drift(1);
    for (unsigned speed = 1; speed <= 4; speed *= 4) {
        sound_speed(speed);
        unsigned steps = 0;
        while (sound_room() >= 1100) {
            sound_write(input, 1100);
            ++steps;
        }
        assert(steps == CAPACITY * speed / 1100 && !sound_drops());
        assert(sound_read(input, 1100) == 1100 && sound_room() >= 1100);
    }
    sound_close();
}

// A continuing consumer must receive silence immediately, even before
// the producer notices the route change or discards a partial 4x group.
static void route_test(void) {
    const int16_t old[] = {27001,-18003, 27001,-18003, 27001,-18003, 27001,-18003};
    const int16_t fresh[] = {-231,831, 0,0};
    int16_t out[4] = {1,1,1,1};
    AudioBufferList buffers = { .mNumberBuffers = 1,
        .mBuffers = {{ .mNumberChannels=2, .mDataByteSize=sizeof(out), .mData=out }} };
    AudioUnitRenderActionFlags flags = 0;
    assert(!sound_start(SOUND_OFFLINE, 65536, 100, 4));
    sink = SOUND_DEVICE; // drive the actual callback, without opening hardware
    unsigned old_token = device_stream = atomic_load(&stream);
    prefill = 1;
    sound_write(old, 4);
    sound_write(old, 3);
    assert(sound_depth() == 1 && partial == 3 && !sound_device_changed());
    invalidate_device(old_token);
    assert(sound_device_changed());
    assert(!render((void *)(uintptr_t)old_token, &flags, NULL, 0, 2, &buffers));
    assert((flags & kAudioUnitRenderAction_OutputIsSilence) && sound_depth() == 1);
    for (unsigned i = 0; i < 4; ++i) assert(!out[i]);
    assert(!sound_start(SOUND_OFFLINE, 65536, 100, 1));
    sink = SOUND_DEVICE;
    device_stream = atomic_load(&stream);
    invalidate_device(old_token);
    assert(!sound_device_changed() && !sound_depth() && !partial && !have_prior && !phase);
    prefill = 1;
    sound_write(fresh, 2);
    flags = 0;
    assert(!render((void *)(uintptr_t)device_stream, &flags, NULL, 0, 2, &buffers));
    assert(!flags && !memcmp(out, fresh, sizeof out));
    sound_close();
    puts("Retired route silent, delayed change ignored, fresh left/right and silence exact.");
}

// Explicit hardware check. Deliver a synthetic change to the real listener
// on its queue without changing the Mac's output device or playing a tone.
static void device_test(void) {
    static const int16_t silent[8192] = {0};
    for (unsigned i = 0; i < 4; i++) {
        assert(!sound_start(SOUND_DEVICE, 65536, 1, i % 2 ? 4 : 1));
        assert(listener && changes && !sound_device_changed());
        sound_write(silent, 4096);
        dispatch_sync(changes, ^{ listener(1, &default_output); });
        assert(sound_device_changed());
        if (i == 1) {
            removal_fails = true;
            sound_close();
            assert(listener_image && listener && changes && !unit);
            const unsigned token = atomic_load(&stream);
            dispatch_sync(changes, ^{ listener(1, &default_output); });
            assert(token == atomic_load(&stream));
            assert(sound_start(SOUND_DEVICE, 65536, 1, 1) != 0);
            removal_fails = false;
        }
        sound_close();
        assert(!unit && !listener && !changes && !listener_image && !sound_device_changed());
    }
    puts("Four live silent device opens, injected changes and teardowns passed.");
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--device")) {
        device_test();
        return 0;
    }
    assert(argc == 1);
    AudioUnitRenderActionFlags flags = 0;
    int16_t out[8];
    AudioBufferList buffers = { .mNumberBuffers = 1,
        .mBuffers = {{ .mNumberChannels=2, .mDataByteSize=sizeof(out), .mData=out }} };
    assert(!sound_configure(SOUND_OFFLINE, 65536, 50));
    prefill=4;
    head=tail=UINT_MAX-2;
    int16_t input[]={32767,-32768, 20,-20, 40,-40, 60,-60};
    sound_write(input,3);
    assert(!render((void *)(uintptr_t)atomic_load(&stream),&flags,NULL,0,4,&buffers));
    assert((flags & kAudioUnitRenderAction_OutputIsSilence) && !out[0]);
    assert(sound_played()==0);
    sound_write(input+6,1);
    flags=0;
    assert(!render((void *)(uintptr_t)atomic_load(&stream),&flags,NULL,0,4,&buffers));
    assert(sound_played()==4 && !flags && head==1 && tail==1);
    assert(out[0]==16383 && out[1]==-16384 && out[2]==10 && out[7]==-30);
    sound_speed(4);
    volume=100;
    prefill=1;
    sound_write(input,1);
    sound_write(input+2,3);
    assert(!render((void *)(uintptr_t)atomic_load(&stream),&flags,NULL,0,4,&buffers));
    assert(sound_played()==5 && out[0]==(32767+120)/4 && out[1]==(-32768-120)/4);
    for(unsigned i=2;i<8;i++)assert(!out[i]);
    void *stale = (void *)(uintptr_t)atomic_load(&stream);
    sound_write(input,4);
    sound_write(input,3);
    assert(sound_depth() == 1 && partial == 3);
    sound_speed(1);
    assert(!sound_depth() && !partial);
    prefill=1;
    sound_write(input,1);
    assert(!render(stale,&flags,NULL,0,1,&buffers));
    assert(!out[0] && !out[1] && sound_depth() == 1);
    assert(!render((void *)(uintptr_t)atomic_load(&stream),&flags,NULL,0,1,&buffers));
    assert(out[0]==32767 && out[1]==-32768);
    for(unsigned i=0;i<3000;++i)sound_write(input,4);
    assert(head-tail==CAPACITY);
    for(unsigned i=0;i<CAPACITY/4;++i) {
        assert(!render((void *)(uintptr_t)atomic_load(&stream),&flags,NULL,0,4,&buffers));
        assert(memcmp(input,out,sizeof input)==0);
    }
    assert(head==tail);
    sound_write(input,4);
    sound_speed(4);
    sound_speed(1);
    assert(!sound_depth() && !partial);
    assert(!sound_read(out,4) && !sound_underruns());
    for (unsigned i=0; i<8; ++i) assert(!out[i]);
    puts("PCM left/right, gain, 4x, silence, prebuffer, overflow and index wrap passed.");
    sound_close();
    check_rate(65536);
    check_rate(30000);
    assert(sound_configure(SOUND_OFFLINE, 0, 50) == kAudio_ParamError);
    puts("Offline stereo, depth, first sound, starvation, drops and silent sink passed at both rates.");
    capacity_test();
    route_test();
    for (int ppm = -50; ppm <= 50; ppm += 100) {
        for (enum trial mode = BASELINE; mode <= LIVE_TARGET; ++mode) {
            drift_test(ppm, false, mode);
            drift_test(ppm, true, mode);
        }
        drift_test(ppm, true, HALF_RING);
        drift_test(ppm, true, DEVICE_QUANTUM);
    }
}
