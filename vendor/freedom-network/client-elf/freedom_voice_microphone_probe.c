// SPDX-License-Identifier: GPL-3.0-or-later
// Local-only microphone probe. No network, playback, Party2, or injection.
#include "freedom_voice_audio.h"

#include <stdio.h>

extern int sceUserServiceInitialize(const void *params);
extern int sceUserServiceTerminate(void);
extern int sceUserServiceGetForegroundUser(int *user_id);

#define PROBE_FRAMES 100 /* Two seconds at 20 ms per frame. */

int main(void) {
    FILE *log = fopen("/data/freedom/voice_microphone_probe.log", "w");
    if (log) {
        setvbuf(log, NULL, _IONBF, 0);
        stdout = log;
        stderr = log;
    }
    setvbuf(stdout, NULL, _IONBF, 0);
    FreedomVoiceMicrophone microphone;
    int16_t frame[FREEDOM_VOICE_FRAME_SAMPLES];
    unsigned int peak = 0, rms = 0, active_frames = 0;
    int user_id = -1;
    int result = sceUserServiceInitialize(NULL);
    if (result != 0) {
        fprintf(stderr, "user service initialization failed: %d\n", result);
        return 1;
    }
    result = sceUserServiceGetForegroundUser(&user_id);
    if (result != 0) {
        fprintf(stderr, "foreground user lookup failed: %d\n", result);
        sceUserServiceTerminate();
        return 2;
    }
    printf("microphone probe user=%d; no network\n", user_id);
    freedom_voice_microphone_init(&microphone);
    result = freedom_voice_microphone_open(&microphone, user_id);
    if (result != FREEDOM_VOICE_OK) {
        fprintf(stderr, "microphone open: %s (%d), native=%d\n",
                freedom_voice_audio_strerror(result), result,
                freedom_voice_microphone_native_error(&microphone));
        sceUserServiceTerminate();
        return 3;
    }
    puts("microphone opened");
    for (unsigned int i = 0; i < PROBE_FRAMES; ++i) {
        for (unsigned int j = 0; j < FREEDOM_VOICE_FRAME_SAMPLES; ++j) frame[j] = 0;
        result = freedom_voice_microphone_read(&microphone, frame,
                                               FREEDOM_VOICE_FRAME_SAMPLES);
        if (result != FREEDOM_VOICE_OK) {
            fprintf(stderr, "microphone frame %u: %s (%d), native=%d\n", i,
                    freedom_voice_audio_strerror(result), result,
                    freedom_voice_microphone_native_error(&microphone));
            freedom_voice_microphone_close(&microphone);
            sceUserServiceTerminate();
            return 4;
        }
        unsigned int frame_peak = 0;
        for (unsigned int j = 0; j < 256; ++j) {
            unsigned int amplitude = frame[j] < 0 ? (unsigned int)-frame[j] : (unsigned int)frame[j];
            if (amplitude > frame_peak) frame_peak = amplitude;
        }
        frame_peak = frame_peak * 1000 / 32768;
        if (frame_peak > peak) peak = frame_peak;
        if (frame_peak >= 1) ++active_frames;
    }
    result = freedom_voice_microphone_close(&microphone);
    sceUserServiceTerminate();
    printf("capture complete: peak=%u/1000 max_rms=%u/1000 active_frames=%u/%u close=%d\n",
           peak, rms, active_frames, PROBE_FRAMES, result);
    return result == FREEDOM_VOICE_OK && active_frames != 0 ? 0 : 5;
}
