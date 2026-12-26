// Stress the real callback using in-memory audio buffers, without a device.
#include "sound.c"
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

int main(void) {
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
}
