// Compiled into audio.dll. Inspection and playback negotiate the same stream.
// Inspection never starts it, requests a render buffer or changes a level.
#define COBJMACROS
#define WIN32_LEAN_AND_MEAN
#include <windows.h>
#include <initguid.h>
#include <mmdeviceapi.h>
#include <audioclient.h>
#include <mmreg.h>

typedef struct {
    IMMDeviceEnumerator *devices;
    IMMDevice *device;
    IAudioClient *client;
    IAudioRenderClient *render;
    WAVEFORMATEX *format;
    HANDLE event;
    UINT32 capacity;
    BOOL floating;
} Endpoint;

static void release_endpoint(Endpoint *e) {
    if (e->render) IAudioRenderClient_Release(e->render);
    if (e->client) IAudioClient_Release(e->client);
    if (e->event) CloseHandle(e->event);
    if (e->format) CoTaskMemFree(e->format);
    if (e->device) IMMDevice_Release(e->device);
    if (e->devices) IMMDeviceEnumerator_Release(e->devices);
}

static BOOL supported(Endpoint *e) {
    const WAVEFORMATEX *f = e->format;
    unsigned tag = f->wFormatTag;
    if (tag == WAVE_FORMAT_EXTENSIBLE) {
        if (f->cbSize < sizeof(WAVEFORMATEXTENSIBLE) - sizeof(*f)) return FALSE;
        const WAVEFORMATEXTENSIBLE *ext = (const WAVEFORMATEXTENSIBLE *)f;
        // PCM and IEEE float share the standard waveform GUID suffix.
        GUID wave = {ext->SubFormat.Data1,0,0x10,{0x80,0,0,0xaa,0,0x38,0x9b,0x71}};
        if (!IsEqualGUID(&ext->SubFormat, &wave) ||
            ext->Samples.wValidBitsPerSample != f->wBitsPerSample ||
            (f->nChannels > 2 && (ext->dwChannelMask & 3) != 3)) return FALSE;
        tag = wave.Data1;
    } else if (f->nChannels > 2) return FALSE;
    e->floating = tag == WAVE_FORMAT_IEEE_FLOAT && f->wBitsPerSample == 32;
    return (e->floating || (tag == WAVE_FORMAT_PCM && f->wBitsPerSample == 16)) &&
        f->nChannels && f->nChannels <= 32 && f->nSamplesPerSec >= 8000 &&
        f->nSamplesPerSec <= 192000 && f->nBlockAlign == f->nChannels * f->wBitsPerSample / 8 &&
        f->nAvgBytesPerSec == f->nSamplesPerSec * f->nBlockAlign;
}

static BOOL open_endpoint(Endpoint *e) {
    if (FAILED(CoCreateInstance(&CLSID_MMDeviceEnumerator, NULL, CLSCTX_INPROC_SERVER,
                                &IID_IMMDeviceEnumerator, (void **)&e->devices)) ||
        FAILED(IMMDeviceEnumerator_GetDefaultAudioEndpoint(e->devices, eRender, eConsole, &e->device)) ||
        FAILED(IMMDevice_Activate(e->device, &IID_IAudioClient, CLSCTX_INPROC_SERVER,
                                  NULL, (void **)&e->client)) ||
        FAILED(IAudioClient_GetMixFormat(e->client, &e->format)) || !supported(e)) return FALSE;
    e->event = CreateEventW(NULL, FALSE, FALSE, NULL);
    return e->event && SUCCEEDED(IAudioClient_Initialize(e->client, AUDCLNT_SHAREMODE_SHARED,
        AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_NOPERSIST, 0, 0, e->format, NULL)) &&
        SUCCEEDED(IAudioClient_SetEventHandle(e->client, e->event)) &&
        SUCCEEDED(IAudioClient_GetBufferSize(e->client, &e->capacity)) && e->capacity &&
        SUCCEEDED(IAudioClient_GetService(e->client, &IID_IAudioRenderClient, (void **)&e->render));
}

static DWORD WINAPI inspect_endpoint(void *unused) {
    (void)unused;
    if (FAILED(CoInitializeEx(NULL, COINIT_MULTITHREADED))) return 0;
    Endpoint e = {0};
    BOOL available = open_endpoint(&e);
    release_endpoint(&e);
    CoUninitialize();
    return available;
}

// The isolated inspector process owns the deadline, including COM teardown.
int sound_endpoint(void) {
    HANDLE thread = CreateThread(NULL, 0, inspect_endpoint, NULL, 0, NULL);
    if (!thread) return -1;
    DWORD result;
    int status = WaitForSingleObject(thread, 5000) == WAIT_OBJECT_0 &&
        GetExitCodeThread(thread, &result) && result <= 1 ? (int)result : -1;
    CloseHandle(thread);
    return status;
}
