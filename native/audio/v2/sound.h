#ifndef TAMES_AUDIO_V2_SOUND_H
#define TAMES_AUDIO_V2_SOUND_H

#include <stddef.h>
#include <stdint.h>

// Return the audio ABI and copy the pinned SHA-256 hex digest including its terminator.
enum { SOUND_ABI = 3 };
int sound_build(uint8_t *dst, unsigned capacity);
unsigned sound_capacity(void);
unsigned sound_capacity_bytes(void);

// The thread that owns the output device is the only producer.
enum sound_sink { SOUND_SILENT, SOUND_OFFLINE, SOUND_DEVICE };
// The controller owns a separate stream. Cue zero cancels the active sequence.
int sound_menu_start(unsigned sink);
void sound_menu_music(unsigned percent);
int sound_menu_command(unsigned sequence, unsigned cue, unsigned percent);
int sound_menu_trace(unsigned sequence, double *times, unsigned bytes);
double sound_menu_now(void);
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
