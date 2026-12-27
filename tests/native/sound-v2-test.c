// Exercise the candidate ring and drift controller without opening a device.
#include "sound.c"
#include <assert.h>
#include <math.h>
#include <stdio.h>

_Static_assert(CAPACITY == 16384 && PPM == 1000000 && LIMIT == 250, "candidate PCM limits");
static int16_t input[2 * (CAPACITY + 1)], output[2 * (CAPACITY + 1)];

static void bounds_and_reset(unsigned hz, unsigned burst) {
    assert(!sound_start(SOUND_OFFLINE, hz, 100, 1));
    assert(!producer_qos && !playback_activity);
    sound_drift(1);
    assert(prefill == (hz == 65536 ? 3276 : 6553));
    assert(target == (hz == 65536 ? 4914 : 9829));
    assert(sound_submit(input, 3) == kAudio_ParamError);
    assert(sound_submit(input, sizeof input) == kAudio_ParamError && !sound_depth());
    assert(!sound_submit(input, CAPACITY * 4));
    assert(!sound_read(output, CAPACITY + 1) && sound_depth() == CAPACITY);
    assert(sound_read(output, CAPACITY) == CAPACITY && !memcmp(input, output, CAPACITY * 4));

    sound_drift(1);
    sound_write(input, target);
    assert(sound_room() == (hz == 65536 ? 11467 : 6553) && sound_room() >= 2 * burst);
    assert(sound_read(output, target) == target);
    sound_write(input, 1);
    const double normal = filtered;
    assert(fabs(normal - (.98 * prefill + .02 * .5)) < 1e-6);

    sound_speed(4);
    assert(adaptive && !primed && !sound_depth() && !phase && !have_prior && filtered == prefill);
    for (unsigned i = 0; i < 4; ++i) sound_write(input, prefill);
    assert(sound_read(output, prefill) == prefill);
    // Four updates at the same midpoint must have the weight of one normal update.
    for (unsigned i = 0; i < 4; ++i) {
        sound_write(input, 4);
        assert(sound_read(output, 1) == 1);
    }
    assert(fabs(filtered - normal) < 1e-6);
    sound_write(input, 7);
    assert(partial == 3 && sum_l && sum_r && have_prior && phase && sound_saturation());
    assert(sound_room() == 4 * ((uint64_t)(CAPACITY - 1) * PPM / (PPM + LIMIT)) - 3);
    sound_speed(1);
    assert(adaptive && !primed && !sound_depth() && !partial && !sum_l && !sum_r && !have_prior);
    assert(!phase && !sound_correction() && !sound_saturation() && filtered == prefill);
    sound_close();
}

static void drift_test(unsigned hz, unsigned burst, unsigned speed, int ppm, bool large) {
    enum { CLOCK = 16777216, STEP = 280896, SECONDS = 1800 };
    const unsigned irregular[] = {64, 384, 192, 512, 256, 96, 288};
    const double device_hz = hz * (1.0 + (double)ppm / PPM);
    const uint64_t wall_clock = (uint64_t)CLOCK * speed;
    uint64_t cycles = STEP, generated = 0, pulled = 0, calls = 0, played_frames = 0, expected = 0;
    unsigned startup_caps = 0;
    assert(!sound_start(SOUND_OFFLINE, hz, 100, speed));
    sound_drift(1);
    for (;;) {
        // Only the producer accelerates. Every five wall minutes, delay writes
        // for 50 or 60 ms while the device keeps pulling, then catch up in full.
        double production = (double)cycles / wall_clock;
        if (production >= 300 && production < SECONDS) {
            double resume = (unsigned)production / 300 * 300 + (large ? .060 : .050);
            if (production < resume) production = resume;
        }
        unsigned count = (large ? 699 + (calls % 7 == 6) : irregular[calls % 7]) * (hz / 65536);
        double device_time = (pulled + count) / device_hz;
        if (production <= device_time) {
            if (production > SECONDS) break;
            uint64_t due = cycles / (CLOCK / hz);
            assert(due - generated <= burst && sound_room() >= burst);
            sound_write(input, due - generated);
            int adjust = sound_correction();
            assert(adjust >= -LIMIT && adjust <= LIMIT);
            if (production <= 180) startup_caps = sound_saturation();
            else assert(adjust > -LIMIT && adjust < LIMIT && sound_saturation() == startup_caps);
            // Count complete groups across submissions, retaining fractional output.
            expected += (due / speed - generated / speed) * (PPM + adjust);
            assert(played_frames + sound_depth() == expected / PPM && partial == due % speed);
            generated = due;
            cycles += STEP;
        } else {
            if (device_time > SECONDS) break;
            bool ready = played_frames || sound_depth() >= prefill;
            unsigned got = sound_read(output, count);
            assert(got == (ready ? count : 0));
            if (!played_frames && got) assert(sound_first() == pulled + 1);
            for (unsigned i = 0; i < got; ++i)
                assert(output[2*i] > 0 && output[2*i] == -output[2*i+1]);
            played_frames += got;
            pulled += count;
            ++calls;
        }
    }
    assert(cycles / STEP - 1 == SECONDS * wall_clock / STEP);
    assert(played_frames && sound_minimum_depth() && !sound_drops() && !sound_underruns());
    assert(sound_largest_pull() == (large ? 700 : 512) * (hz / 65536));
    printf("%u Hz %ux %+d ppm %s, 1800s, minimum depth %u, zero gaps/drops\n",
           hz, speed, ppm, large ? "large" : "irregular", sound_minimum_depth());
    sound_close();
}

static void menu_test(void) {
    enum { PER_MS = 48, BLOCK = 60 * PER_MS };
    const unsigned ms[] = {18, 35, 24, 44};
    int16_t cues[4][2 * BLOCK], buf[2 * BLOCK];
    unsigned onset[4];
    double times[2];

    assert(!sound_menu_start(SOUND_OFFLINE));
    assert(sound_menu_command(0, 1, 100));
    assert(sound_menu_command(1, 5, 100));
    assert(sound_menu_command(1, 1, 101));
    const double origin = sound_menu_now();
    for (unsigned i = 0; i < 4; ++i) {
        memset(buf, 1, sizeof buf);
        assert(!sound_read(buf, BLOCK));
        for (unsigned j = 0; j < 2 * BLOCK; ++j) assert(!buf[j]);

        const unsigned seq = i + 1, frames = ms[i] * PER_MS;
        const double start = sound_menu_now();
        assert(fabs(start - origin - (2*i + 1) * 60.0) < 1e-6);
        assert(!sound_menu_command(seq, seq, 100));
        assert(!sound_menu_trace(seq, times, sizeof times));
        memset(cues[i], 1, sizeof cues[i]);
        assert(sound_read(cues[i], BLOCK) == frames);

        onset[i] = frames;
        unsigned last = 0;
        for (unsigned j = 0; j < BLOCK; ++j) {
            if (!cues[i][2*j] && !cues[i][2*j+1]) continue;
            assert(j < frames);
            if (onset[i] == frames) onset[i] = j;
            last = j;
        }
        assert(onset[i] < last);
        assert(sound_menu_trace(seq, times, sizeof times) == 2);
        // Timestamps are quantized to nanoseconds. One sample spans 20833.33 ns.
        assert(fabs(times[0] - start - (double)onset[i] / PER_MS) < 1e-6);
        assert(fabs(times[1] - start - (double)last / PER_MS) < 1e-6);
        for (unsigned j = 0; j < i; ++j) {
            unsigned common = ms[j] < ms[i] ? ms[j] : ms[i];
            assert(memcmp(cues[i], cues[j], 2 * common * PER_MS * sizeof(int16_t)));
        }
    }

    // Replace a pending cue, then interrupt its replacement at the first audible frame.
    assert(!sound_menu_command(5, 3, 100));
    assert(!sound_menu_command(6, 4, 100));
    assert(sound_menu_command(6, 0, 0));
    assert(sound_menu_command(5, 0, 0));
    const unsigned count = onset[3] + 1;
    assert(sound_read(buf, count) == count);
    assert(!memcmp(buf, cues[3], 2 * count * sizeof(int16_t)));
    assert(sound_menu_trace(6, NULL, sizeof times) <= 0);
    assert(sound_menu_trace(6, times, sizeof times - 1) <= 0);
    assert(sound_menu_trace(6, times, sizeof times) == 1);
    assert(times[0] == times[1]);
    assert(!sound_menu_command(7, 1, 100));
    assert(!sound_menu_trace(6, times, sizeof times));
    assert(sound_read(buf, BLOCK) == ms[0] * PER_MS);
    assert(!memcmp(buf, cues[0], sizeof buf));

    assert(!sound_menu_command(8, 2, 100));
    assert(sound_read(buf, onset[1] + 1) == onset[1] + 1);
    assert(sound_menu_trace(8, times, sizeof times) == 1);
    assert(!sound_menu_command(9, 0, 0));
    assert(!sound_menu_trace(8, times, sizeof times));
    memset(buf, 1, sizeof buf);
    assert(!sound_read(buf, BLOCK));
    for (unsigned j = 0; j < 2 * BLOCK; ++j) assert(!buf[j]);
    assert(!sound_underruns());
    sound_close();
}

static void route_test(void) {
    const int16_t old[] = {1200,-400, 1200,-400, 1200,-400, 1200,-400};
    const int16_t fresh[] = {-120,400, -140,600, -160,800, -180,1000};
    const int16_t silence[4] = {0};
    int16_t out[4];
    AudioBufferList buffers = { .mNumberBuffers = 1, .mBuffers = {{2, sizeof out, out}} };
    double times[2];

    for (unsigned is_menu = 0; is_menu < 2; ++is_menu) {
        assert(!(is_menu ? sound_menu_start(SOUND_OFFLINE)
                         : sound_start(SOUND_OFFLINE, 65536, 100, 4)));
        sink = SOUND_DEVICE; // Simulate the listener and render callbacks without opening a unit.
        const unsigned token = device_stream = atomic_load(&stream);
        void *stale = (void *)(uintptr_t)token;
        AudioUnitRenderActionFlags flags = 0;
        if (is_menu) {
            assert(!sound_menu_command(1, 2, 100));
        } else {
            sound_drift(1);
            for (unsigned i = 0; i < prefill; ++i) sound_write(old, 4);
        }
        assert(!render(stale, &flags, NULL, 0, 2, &buffers));
        assert(!flags && out[0] && out[1] && !sound_device_changed());
        if (is_menu) {
            assert(cursor == 2 && sound_menu_trace(1, times, sizeof times) == 1);
        } else {
            sound_write(old, 4);
            sound_write(old, 3);
            assert(partial == 3 && sum_l && sum_r && phase && have_prior);
        }
        const unsigned depth = sound_depth();
        invalidate_device(token);
        assert(sound_device_changed());
        assert(sound_submit(old, sizeof old));
        if (is_menu) assert(sound_menu_command(2, 1, 100));
        assert(!render(stale, &flags, NULL, 0, 2, &buffers));
        assert((flags & kAudioUnitRenderAction_OutputIsSilence) && !memcmp(out, silence, sizeof out));
        assert(is_menu ? cursor == 2 : sound_depth() == depth);

        assert(!(is_menu ? sound_menu_start(SOUND_OFFLINE)
                         : sound_start(SOUND_OFFLINE, 65536, 100, 4)));
        sink = SOUND_DEVICE;
        device_stream = atomic_load(&stream);
        void *current = (void *)(uintptr_t)device_stream;
        assert(!sound_depth() && !primed && !partial && !sum_l && !sum_r && !phase && !have_prior);
        memset(out, 1, sizeof out);
        flags = 0;
        assert(!render(current, &flags, NULL, 0, 2, &buffers));
        assert((flags & kAudioUnitRenderAction_OutputIsSilence) && !memcmp(out, silence, sizeof out));
        if (is_menu) {
            assert(!sound_menu_command(1, 1, 100));
            assert(!sound_menu_trace(1, times, sizeof times));
        } else {
            for (unsigned i = 0; i < prefill; ++i) sound_write(fresh, 4);
        }
        invalidate_device(token); // Delayed notification from the old default output.
        assert(!sound_device_changed());
        memset(out, 1, sizeof out);
        flags = 0;
        assert(!render(stale, &flags, NULL, 0, 2, &buffers));
        assert((flags & kAudioUnitRenderAction_OutputIsSilence) && !memcmp(out, silence, sizeof out));
        assert(is_menu ? !cursor : sound_depth() == prefill);
        flags = 0;
        assert(!render(current, &flags, NULL, 0, 2, &buffers) && !flags);
        for (unsigned i = 0; i < 2; ++i) {
            assert(out[2*i] == (is_menu ? cues[1][i] : -150));
            assert(out[2*i+1] == (is_menu ? cues[1][i] : 700));
        }
        sound_close();
    }
}

// Explicit live check. No samples are submitted to the output.
static void device_qos_test(void) {
    assert(!sound_start(SOUND_DEVICE, 65536, 0, 1) && !producer_qos && !playback_activity);
    assert(!sound_start(SOUND_DEVICE, 65536, 1, 1) && producer_qos && playback_activity);
    pthread_override_t owner = producer_qos;
    id activity = playback_activity;
    assert(!sound_configure(SOUND_DEVICE, 65536, 2) && producer_qos == owner);
    assert(playback_activity == activity);
    sound_speed(4);
    assert(factor == 4 && producer_qos && playback_activity);
    assert(!sound_configure(SOUND_DEVICE, 65536, 0) && !producer_qos && !playback_activity);
    assert(!sound_start(SOUND_DEVICE, 65536, 1, 1) && producer_qos && playback_activity);
    assert(!sound_menu_start(SOUND_DEVICE) && !producer_qos && !playback_activity);
    assert(!sound_start(SOUND_DEVICE, 65536, 1, 1) && producer_qos && playback_activity);
    sound_close();
    assert(!producer_qos && !playback_activity);
    sound_close();
    assert(!producer_qos && !playback_activity);
    puts("Live producer priority and timer activity acquired, renewed and released. Menu and mute unaffected.");
}

int main(int argc, char **argv) {
    if (argc == 2 && !strcmp(argv[1], "--device")) {
        device_qos_test();
        return 0;
    }
    assert(argc == 1);
    route_test();
    menu_test();
    for (int i = 0; i < CAPACITY; ++i) {
        input[2*i] = i + 1;
        input[2*i+1] = -(i + 1);
    }
    for (unsigned hz = 65536; hz <= 131072; hz *= 2) {
        unsigned burst = hz == 65536 ? 1130 : 2227;
        bounds_and_reset(hz, burst);
        for (unsigned speed = 1; speed <= 4; speed *= 4)
            for (int ppm = -50; ppm <= 50; ppm += 100)
                for (int large = 0; large <= 1; ++large)
                    drift_test(hz, burst, speed, ppm, large);
    }
}
