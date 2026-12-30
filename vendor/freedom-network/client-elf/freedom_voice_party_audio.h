#ifndef FREEDOM_VOICE_PARTY_AUDIO_H
#define FREEDOM_VOICE_PARTY_AUDIO_H

#include <stdint.h>
#include <stdio.h>

typedef struct {
    int32_t daemon_pid;
    uint64_t map;
    unsigned grains;
    int running;
} FreedomPartyAudio;

/* FW 13.60 only. Uses the verified PartyDaemon worker and current local user. */
int freedom_party_audio_start(FreedomPartyAudio *audio, FILE *log);
/* Returns 1 for a grain, 0 if not ready, -1 for a worker/process error. */
int freedom_party_audio_capture(FreedomPartyAudio *audio, int16_t grain[256]);
/* Returns 0 when accepted, 1 when the worker is busy, -1 on error. */
int freedom_party_audio_playback(FreedomPartyAudio *audio,
                                 const int16_t stereo_grain[512]);
/* Returns the current daemon PID, or -1 if it is unavailable. */
int freedom_party_audio_daemon_pid(void);
/* Stops, joins and unmaps the worker. Returns 0 on clean release,
 * 1 when the old daemon exited, -1 when cleanup is uncertain. */
int freedom_party_audio_stop(FreedomPartyAudio *audio, FILE *log);

#endif
