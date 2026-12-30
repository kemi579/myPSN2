#include "freedom_voice_pcm.h"

#include <string.h>

int freedom_voice_downsample_grain(FreedomVoiceDownsampler *state,
                                   const int16_t input[256],
                                   int16_t output[320]) {
    if (!state || !input || !output || state->phase > 2 || state->used >= 320)
        return -1;
    int ready = 0;
    for (size_t i = 0; i < 256; i++) {
        state->sum += input[i];
        if (++state->phase != 3) continue;
        state->frame[state->used++] = (int16_t)(state->sum / 3);
        state->sum = 0;
        state->phase = 0;
        if (state->used == 320) {
            memcpy(output, state->frame, sizeof(state->frame));
            state->used = 0;
            ready = 1;
        }
    }
    return ready;
}

void freedom_voice_upsample_frame(const int16_t input[320],
                                  int16_t output[1920]) {
    if (!input || !output) return;
    for (size_t i = 0; i < 320; i++) {
        int16_t sample = input[i];
        for (size_t repeat = 0; repeat < 3; repeat++) {
            size_t pos = (i * 3 + repeat) * 2;
            output[pos] = sample;
            output[pos + 1] = sample;
        }
    }
}
