#ifndef TERMGBA_SOUND_H
#define TERMGBA_SOUND_H

#include <stddef.h>
#include <stdint.h>

// The emulation thread owns the output device and is the only producer.
enum sound_sink { SOUND_SILENT, SOUND_OFFLINE, SOUND_DEVICE };
int sound_configure(unsigned sink, double sample_rate, unsigned percent);
int sound_start(unsigned sink, double sample_rate, unsigned percent, unsigned speed);
unsigned sound_depth(void);
unsigned sound_room(void); // Safe number of additional input stereo frames.
void sound_drift(int enabled);
int sound_correction(void);
unsigned sound_saturation(void);
unsigned sound_drops(void);
unsigned sound_underruns(void);
unsigned sound_first(void); // One-based output frame of first nonzero PCM, zero while waiting.
unsigned sound_largest_pull(void);
unsigned sound_minimum_depth(void);
unsigned sound_shortage_request(void);
unsigned sound_shortage_available(void);
unsigned sound_read(int16_t *stereo, unsigned frames);
int sound_set(double sample_rate, unsigned percent);
void sound_close(void);
void sound_speed(unsigned speed);
void sound_write(const int16_t *stereo, size_t frames);
int sound_submit(const int16_t *stereo, unsigned bytes);
unsigned sound_played(void);
unsigned sound_device_changed(void);

#endif
