// Build against the recipe's staged sources. Never open a real output.
#include <assert.h>
#include "audio.c"

#ifndef _WIN32
static uint64_t device_ns(void) { return 0; }
static void close_device(void) {}
static int start_device(double hz) { (void)hz; return -1; }
unsigned sound_device_changed(void) { return 0; }
#else
// Stall a private test thread in place of the owner. Closing must return,
// keep the event handles alive, and exclude a second owner until it exits.
static DWORD WINAPI stall(void *gate) {
    return WaitForSingleObject(gate, 5000);
}
static void shutdown_test(void) {
    HANDLE gate = CreateEventW(NULL, TRUE, FALSE, NULL);
    stop = CreateEventW(NULL, TRUE, FALSE, NULL);
    worker = CreateThread(NULL, 0, stall, gate, 0, NULL);
    assert(gate && stop && worker);
    ULONGLONG begin = GetTickCount64();
    sound_close();
    assert(GetTickCount64() - begin < 1500 && worker && start_device(48000) != 0);
    SetEvent(gate);
    assert(WaitForSingleObject(worker, 1000) == WAIT_OBJECT_0);
    sound_close();
    assert(!worker && !stop);
    CloseHandle(gate);
}
#endif

static int16_t input[2 * CAPACITY];
static float result[6 * 24000];

static void boundary(unsigned hz, unsigned output) {
    // One quarter second, 128 alternating cycles. Distinct channel gains
    // expose swaps, clipping and applying the mixer's percentage twice.
    const unsigned pairs = hz / 4, frames = output / 4;
    assert(sound_start(SOUND_OFFLINE, hz, 50, 1) == 0);
    for (unsigned i = 0; i < pairs; ++i) {
        int sign = (i * 256 / pairs) % 2 ? -1 : 1;
        input[2*i] = sign * 16384;
        input[2*i+1] = -sign * 8192;
    }
    assert(sound_submit(input, pairs * 4) == 0);
    unsigned before = sound_played();
    Converter c = {.hz=hz, .output=output, .channels=6, .floating=true};
    memset(result, 0xff, sizeof result);
    for (unsigned i = 0; i < frames;) {
        unsigned n = (i % 137) + 1;
        if (n > frames - i) n = frames - i;
        convert(&c, result + i*6, n);
        i += n;
    }
    assert(sound_played() - before == pairs && !sound_depth() && c.phase == 0);
    int prior = 0, changes = 0;
    for (unsigned i = 0; i < frames; ++i) {
        const float *p = result + i*6;
        assert(fabs(p[0]) <= .125 && p[0] == -2 * p[1]);
        for (int j = 2; j < 6; ++j) assert(p[j] == 0);
        if (!p[0]) continue;
        int sign = p[0] > 0 ? 1 : -1;
        if (prior && prior != sign) ++changes;
        prior = sign;
    }
    assert(changes == 255 && result[6*8] == .125f && result[6*8+1] == -.0625f);
    sound_close();
}

int main(void) {
    // One 20 ms device buffer spans the entire 18 ms move cue.
    assert(sound_menu_start(SOUND_OFFLINE) == 0);
    assert(sound_menu_command(1, 1, 50) == 0);
    Converter menu_output = {.hz=MENU_HZ, .output=MENU_HZ, .channels=2, .floating=true};
    convert(&menu_output, result, 20 * MENU_MS);
    double times[2];
    assert(sound_menu_trace(1, times, sizeof times) == 2);
    assert(times[1] - times[0] > 16 && times[1] - times[0] <= 18);
    sound_close();

    boundary(65536, 48000);
    boundary(48000, 44100);
    boundary(48000, 96000);
    boundary(48000, 48000);
    assert(sound_capacity() == 16384 && sound_capacity_bytes() == 65536);
    assert(sound_start(SOUND_OFFLINE, 48000, 100, 1) == 0);
    assert(sound_submit(input, sizeof input + 4) != 0);
    assert(sound_submit(input, sizeof input) == 0 && sound_room() == 0);
    assert(sound_submit(input, 4) == 0 && sound_drops() == 1 && sound_depth() == CAPACITY);
    Converter c = {.hz=48000, .output=48000, .channels=2};
    int16_t out[4];
    convert(&c, out, 2);
    assert(out[2] == 16384 && out[3] == -8192);
    c.channels = 1;
    convert(&c, out, 1);
    assert(out[0] == 4096);
    sound_close();
    assert(sound_depth() == 0);
#ifdef _WIN32
    shutdown_test();
#endif
    return 0;
}
