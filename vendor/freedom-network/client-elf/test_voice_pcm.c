#include "freedom_voice_pcm.h"
#include <assert.h>
#include <stdint.h>
#include <string.h>

int main(void) {
    FreedomVoiceDownsampler state = {0};
    int16_t grain[256], frame[320], stereo[1920];
    for (size_t i = 0; i < 256; i++) grain[i] = 12345;
    unsigned frames = 0;
    for (unsigned g = 0; g < 15; g++) {
        int ready = freedom_voice_downsample_grain(&state, grain, frame);
        assert(ready >= 0);
        if (!ready) continue;
        frames++;
        for (size_t i = 0; i < 320; i++) assert(frame[i] == 12345);
        freedom_voice_upsample_frame(frame, stereo);
        for (size_t i = 0; i < 1920; i++) assert(stereo[i] == 12345);
    }
    assert(frames == 4);
    assert(state.used == 0 && state.phase == 0 && state.sum == 0);
    memset(&state, 0, sizeof(state));
    for (unsigned g = 0; g < 4; g++) {
        for (size_t i = 0; i < 256; i++)
            grain[i] = (int16_t)((g * 256 + i) % 3 == 0 ? 30000 : -15000);
        int ready = freedom_voice_downsample_grain(&state, grain, frame);
        if (ready == 1) {
            for (size_t i = 0; i < 320; i++) assert(frame[i] == 0);
        }
    }
    return 0;
}
