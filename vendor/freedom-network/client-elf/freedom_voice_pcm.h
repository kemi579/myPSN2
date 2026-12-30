#ifndef FREEDOM_VOICE_PCM_H
#define FREEDOM_VOICE_PCM_H

#include <stddef.h>
#include <stdint.h>

typedef struct {
    int32_t sum;
    unsigned phase;
    size_t used;
    int16_t frame[320];
} FreedomVoiceDownsampler;

/* Consume one native 256-sample, 48 kHz mono capture grain. Returns 1 and
 * writes a complete 320-sample, 16 kHz frame when ready; otherwise 0. */
int freedom_voice_downsample_grain(FreedomVoiceDownsampler *state,
                                   const int16_t input[256],
                                   int16_t output[320]);

/* Expand one 20 ms, 16 kHz mono frame to 960 stereo frames at 48 kHz.
 * The 1920 output samples feed the native 256-stereo-frame playback queue. */
void freedom_voice_upsample_frame(const int16_t input[320],
                                  int16_t output[1920]);

#endif
