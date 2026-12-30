// SPDX-License-Identifier: GPL-3.0-or-later
// Standalone local audible-tone probe: no network, injection, or Party2 access.
#include "freedom_voice_audio.h"

#include <stdio.h>
#include <unistd.h>

#define PROBE_FRAMES 150 /* 3 seconds at 20 ms per frame. */

extern int sceUserServiceInitialize(const void *params);
extern int sceUserServiceTerminate(void);
extern int sceUserServiceGetForegroundUser(int *user_id);

int main(void) {
    FILE *diagnostic = fopen("/data/freedom/voice_audio_probe.log", "w");
    if (diagnostic) {
        setvbuf(diagnostic, NULL, _IONBF, 0);
        stdout = diagnostic;
        stderr = diagnostic;
    }
    FreedomVoicePlayback playback;
    int16_t frame[FREEDOM_VOICE_FRAME_SAMPLES];
    uint32_t phase = 0;
    int result;
    int user_id = -1;

    setvbuf(stdout, NULL, _IONBF, 0);
    freedom_voice_playback_init(&playback);
    puts("freedom voice: local playback tone probe (no network/injection)");
    result = sceUserServiceInitialize(NULL);
    if (result != 0) {
        fprintf(stderr, "user service initialization failed: %d\n", result);
        return 5;
    }
    result = sceUserServiceGetForegroundUser(&user_id);
    if (result != 0) {
        fprintf(stderr, "initial user lookup failed: %d\n", result);
        sceUserServiceTerminate();
        return 4;
    }
    printf("initial user=%d\n", user_id);
    for (int attempt = 0; attempt < 20; ++attempt) {
        result = freedom_voice_playback_open(&playback, user_id,
                                             FREEDOM_VOICE_VOLUME_MAX / 2);
        if (result == FREEDOM_VOICE_OK) break;
        printf("playback open attempt=%d result=%d native=%d\n", attempt,
               result, freedom_voice_playback_native_error(&playback));
        usleep(500000);
    }
    if (result != FREEDOM_VOICE_OK) {
        fprintf(stderr, "playback open: %s (%d), native=%d\n",
                freedom_voice_audio_strerror(result), result,
                freedom_voice_playback_native_error(&playback));
        sceUserServiceTerminate();
        return 1;
    }

    for (unsigned int i = 0; i < PROBE_FRAMES; ++i) {
        FreedomVoiceActivity activity;
        result = freedom_voice_generate_tone(frame, FREEDOM_VOICE_FRAME_SAMPLES,
                                             &phase, 440, 12000);
        if (result == FREEDOM_VOICE_OK)
            activity = freedom_voice_activity_measure(frame);
        if (result == FREEDOM_VOICE_OK)
            result = freedom_voice_playback_write(
                &playback, frame, FREEDOM_VOICE_FRAME_SAMPLES);
        if (result != FREEDOM_VOICE_OK) {
            fprintf(stderr, "tone frame %u: %s (%d), native=%d\n", i,
                    freedom_voice_audio_strerror(result), result,
                    freedom_voice_playback_native_error(&playback));
            freedom_voice_playback_close(&playback);
            sceUserServiceTerminate();
            return 2;
        }
        if (i == 0)
            printf("frame: 320 samples, peak=%u/1000 rms=%u/1000 active=%u\n",
                   activity.peak, activity.rms, activity.active ? 1U : 0U);
    }

    result = freedom_voice_playback_close(&playback);
    if (result != FREEDOM_VOICE_OK) {
        fprintf(stderr, "playback close: %s (%d), native=%d\n",
                freedom_voice_audio_strerror(result), result,
                freedom_voice_playback_native_error(&playback));
        sceUserServiceTerminate();
        return 3;
    }
    sceUserServiceTerminate();
    puts("freedom voice: local tone completed");
    return 0;
}
