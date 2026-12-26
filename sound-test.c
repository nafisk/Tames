// Stress the real callback using in-memory audio buffers, without a device.
#include "sound.c"
#include <assert.h>
#include <limits.h>
#include <stdio.h>

int main(void) {
    AudioUnitRenderActionFlags flags = 0;
    int16_t out[8];
    AudioBufferList buffers = { .mNumberBuffers = 1,
        .mBuffers = {{ .mNumberChannels=2, .mDataByteSize=sizeof(out), .mData=out }} };
    unit=(AudioUnit)(void*)out;
    volume=50;
    prefill=4;
    head=tail=UINT_MAX-2;
    int16_t input[]={32767,-32768, 20,-20, 40,-40, 60,-60};
    sound_write(input,3);
    assert(!render(NULL,&flags,NULL,0,4,&buffers));
    assert((flags & kAudioUnitRenderAction_OutputIsSilence) && !out[0]);
    assert(sound_played()==0);
    sound_write(input+6,1);
    flags=0;
    assert(!render(NULL,&flags,NULL,0,4,&buffers));
    assert(sound_played()==4 && !flags && head==1 && tail==1);
    assert(out[0]==16383 && out[1]==-16384 && out[2]==10 && out[7]==-30);
    sound_speed(4);
    volume=100;
    prefill=1;
    sound_write(input,1);
    sound_write(input+2,3);
    assert(!render(NULL,&flags,NULL,0,4,&buffers));
    assert(sound_played()==5 && out[0]==(32767+120)/4 && out[1]==(-32768-120)/4);
    for(unsigned i=2;i<8;i++)assert(!out[i]);
    sound_write(input,3);
    sound_speed(1);
    sound_write(input,1);
    assert(!render(NULL,&flags,NULL,0,1,&buffers));
    assert(out[0]==32767 && out[1]==-32768);
    for(unsigned i=0;i<3000;++i)sound_write(input,4);
    assert(head-tail==CAPACITY);
    for(unsigned i=0;i<CAPACITY/4;++i) {
        assert(!render(NULL,&flags,NULL,0,4,&buffers));
        assert(memcmp(input,out,sizeof input)==0);
    }
    assert(head==tail);
    puts("PCM left/right, gain, 4x, silence, prebuffer, overflow and index wrap passed.");
    unit=NULL;
}
