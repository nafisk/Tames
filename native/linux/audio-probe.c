#include <SDL2/SDL_audio.h>
#include <stdio.h>

int main(void) {
    if (SDL_AudioInit(NULL) != 0) {
        puts("no-output");
        return 0;
    }
    SDL_AudioSpec spec = {.freq = 48000, .format = AUDIO_S16SYS, .channels = 2, .samples = 512};
    SDL_AudioDeviceID device = SDL_OpenAudioDevice(NULL, 0, &spec, NULL, 0);
    if (device) SDL_CloseAudioDevice(device);
    SDL_AudioQuit();
    puts(device ? "available" : "no-output");
    return 0;
}
