// Exercise the candidate ring and drift controller without opening a device.
#include "sound.c"
#include <assert.h>
#include <math.h>
#include <stdio.h>

_Static_assert(CAPACITY == 16384 && PPM == 1000000 && LIMIT == 250, "candidate PCM limits");
static int16_t input[2 * (CAPACITY + 1)], output[2 * (CAPACITY + 1)];

static void bounds_and_reset(unsigned hz, unsigned burst) {
    assert(!sound_start(SOUND_OFFLINE, hz, 100, 1));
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

int main(void) {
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
