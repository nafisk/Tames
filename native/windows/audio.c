#include <stdint.h>
#include <stdbool.h>
#include <string.h>

static uint64_t device_ns(void);
static void close_device(void);
static int start_device(double hz);
enum { kAudio_ParamError = -50 };
#include "mixer.inc"

// Phase is in source frames scaled by the device rate. Carry the last two
// pairs so a fractional crossing can straddle any two WASAPI buffers.
typedef struct {
    double hz, phase;
    unsigned output, channels;
    bool floating;
    int16_t history[4];
} Converter;

static void convert(Converter *c, void *buffer, unsigned frames) {
    // Both rates are bounded to 8..192 kHz. Limit scratch to 128 output
    // frames at the maximum 24:1 ratio, independent of endpoint capacity.
    enum { BLOCK = 128 };
    int16_t pcm[4 + 2 * BLOCK * 24];
    unsigned char *out = buffer;
    // Chunks in one device buffer share a clock. Timestamp each at its
    // source frame offset, independent of how quickly the CPU fills it.
    const bool menu_buffer = menu;
    const uint64_t start = menu_buffer ? device_ns() : 0;
    uint64_t pulled = 0;
    while (frames) {
        unsigned n = frames < BLOCK ? frames : BLOCK;
        double end = c->phase + n * c->hz;
        unsigned count = (unsigned)(end / c->output);
        memcpy(pcm, c->history, sizeof c->history);
        if (menu_buffer) {
            menu_pull(pcm + 4, count, start + pulled * 1000000 / MENU_MS);
            pulled += count;
        } else pull(pcm + 4, count);
        for (unsigned i = 1; i <= n; ++i) {
            double at = c->phase + i * c->hz;
            unsigned index = (unsigned)(at / c->output);
            double mix = (at - index * c->output) / c->output;
            const int16_t *p = pcm + 2 * index;
            double left = p[0] + (p[2] - p[0]) * mix;
            double right = p[1] + (p[3] - p[1]) * mix;
            if (c->channels == 1) left = (left + right) * .5;
            unsigned bytes = c->channels * (c->floating ? sizeof(float) : sizeof(int16_t));
            memset(out, 0, bytes);
            if (c->floating) {
                float pair[] = {(float)(left / 32768), (float)(right / 32768)};
                memcpy(out, pair, c->channels == 1 ? sizeof(float) : sizeof pair);
            } else {
                int16_t pair[] = {(int16_t)left, (int16_t)right};
                memcpy(out, pair, c->channels == 1 ? sizeof(int16_t) : sizeof pair);
            }
            out += bytes;
        }
        memcpy(c->history, pcm + 2 * count, sizeof c->history);
        c->phase = end - count * c->output;
        frames -= n;
    }
}

#ifdef _WIN32
#include "audio-probe.c"

static HANDLE worker, stop, ready;
static SRWLOCK mixing = SRWLOCK_INIT;
static double device_rate;
static _Atomic bool lost;

static uint64_t device_ns(void) {
    LARGE_INTEGER ticks, frequency;
    QueryPerformanceFrequency(&frequency);
    QueryPerformanceCounter(&ticks);
    return (uint64_t)(ticks.QuadPart * (1e9 / frequency.QuadPart));
}

unsigned sound_device_changed(void) {
    return sink == SOUND_DEVICE && lost;
}

static void stream_audio(Endpoint *e) {
    Converter c = {.hz = device_rate, .output = e->format->nSamplesPerSec,
                   .channels = e->format->nChannels, .floating = e->floating};
    HANDLE events[] = {stop, e->event};
    if (WaitForSingleObject(stop, 0) != WAIT_TIMEOUT || FAILED(IAudioClient_Start(e->client))) return;
    SetEvent(ready);
    while (WaitForMultipleObjects(2, events, FALSE, 1000) == WAIT_OBJECT_0 + 1) {
        UINT32 padding;
        if (FAILED(IAudioClient_GetCurrentPadding(e->client, &padding)) || padding > e->capacity) break;
        UINT32 frames = e->capacity - padding;
        if (!frames) continue;
        BYTE *dst;
        if (FAILED(IAudioRenderClient_GetBuffer(e->render, frames, &dst))) break;
        // No driver calls inside this gate. A late device must never pull
        // from a replacement queue, even if COM teardown exceeds our wait.
        AcquireSRWLockExclusive(&mixing);
        BOOL cancelled = WaitForSingleObject(stop, 0) != WAIT_TIMEOUT;
        if (!cancelled) convert(&c, dst, frames);
        ReleaseSRWLockExclusive(&mixing);
        if (FAILED(IAudioRenderClient_ReleaseBuffer(e->render, frames,
                cancelled ? AUDCLNT_BUFFERFLAGS_SILENT : 0)) || cancelled) break;
    }
    lost = true;
    IAudioClient_Stop(e->client);
    IAudioClient_Reset(e->client);
}

static DWORD WINAPI render_thread(void *unused) {
    (void)unused;
    if (FAILED(CoInitializeEx(NULL, COINIT_MULTITHREADED))) return 1;
    Endpoint e = {0};
    if (open_endpoint(&e)) stream_audio(&e);
    release_endpoint(&e);
    CoUninitialize();
    return 0;
}

static void close_device(void) {
    if (worker) {
        BOOL closing = WaitForSingleObject(stop, 0) == WAIT_OBJECT_0;
        if (!closing) {
            SetEvent(stop);
            AcquireSRWLockExclusive(&mixing);
            ReleaseSRWLockExclusive(&mixing);
        }
        // WIN06 pins the DLL. Retain handles on timeout and refuse another
        // device until the old owner exits. Never terminate a COM thread.
        if (WaitForSingleObject(worker, closing ? 0 : 250) != WAIT_OBJECT_0) return;
        CloseHandle(worker);
        worker = NULL;
    }
    if (stop) CloseHandle(stop);
    if (ready) CloseHandle(ready);
    stop = ready = NULL;
}

static int start_device(double hz) {
    if (worker) return -1;
    stop = CreateEventW(NULL, TRUE, FALSE, NULL);
    ready = CreateEventW(NULL, TRUE, FALSE, NULL);
    device_rate = hz;
    lost = false;
    if (stop && ready) worker = CreateThread(NULL, 0, render_thread, NULL, 0, NULL);
    HANDLE startup[] = {worker, ready};
    if (!worker || WaitForMultipleObjects(2, startup, FALSE, 2000) != WAIT_OBJECT_0 + 1) {
        close_device();
        return -1;
    }
    return 0;
}
#endif
