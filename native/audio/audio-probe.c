// Report availability without starting an audio unit or asking for a name.
#include <CoreAudio/CoreAudio.h>
#include <stdio.h>

int main(void) {
    AudioObjectPropertyAddress property = {
        kAudioHardwarePropertyDefaultOutputDevice,
        kAudioObjectPropertyScopeGlobal, kAudioObjectPropertyElementMain
    };
    AudioDeviceID device = kAudioObjectUnknown;
    UInt32 size = sizeof(device);
    if (AudioObjectGetPropertyData(kAudioObjectSystemObject, &property, 0, NULL,
                                   &size, &device) != noErr || size != sizeof(device)) return 1;
    if (device == kAudioObjectUnknown) {
        puts("no-output");
        return 0;
    }
    property.mSelector = kAudioDevicePropertyDeviceIsAlive;
    UInt32 alive = 0;
    size = sizeof(alive);
    if (AudioObjectGetPropertyData(device, &property, 0, NULL, &size, &alive) != noErr ||
        size != sizeof(alive)) return 1;
    puts(alive ? "available" : "no-output");
    return 0;
}
