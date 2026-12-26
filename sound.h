#ifndef TERMGBA_SOUND_H
#define TERMGBA_SOUND_H

#include <stddef.h>
#include <stdint.h>

// The emulation thread owns the output device and is the only producer.
int sound_set(double sample_rate, unsigned percent);
void sound_close(void);
void sound_speed(unsigned speed);
void sound_write(const int16_t *stereo, size_t frames);
unsigned sound_played(void);

#endif
