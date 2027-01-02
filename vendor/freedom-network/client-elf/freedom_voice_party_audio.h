#ifndef FREEDOM_VOICE_PARTY_AUDIO_H
#define FREEDOM_VOICE_PARTY_AUDIO_H

#include <stdint.h>
#include <stdio.h>

typedef struct {
    int32_t daemon_pid;
    uint64_t map;
    unsigned grains;
    int running;
#if defined(FREEDOM_PARTY_AUDIO_CAVE) && FREEDOM_PARTY_AUDIO_CAVE
    /* PartyLink audio-cave probe state (freedom_voice_party_cave.c).
     * Remote addresses inside ScePartyDaemon; `map`/grains semantics are
     * shared with the echo worker so the presence thread is unchanged. */
    uint64_t cave_ctx;
    uint64_t cave_code;
    uint64_t cave_trap;
    uint64_t cave_ctx_len;
    uint64_t cave_code_len;
    uint64_t cave_trap_len;
    uint32_t mic_rpos;
    uint32_t spk_wpos;
#endif
} FreedomPartyAudio;

/* Default: FW 13.60 echo worker (freedom_voice_party_audio.c).
 * With FREEDOM_PARTY_AUDIO_CAVE=1: PartyLink cave in AUDIO_MODE_BRIDGE
 * (freedom_voice_party_cave.c), symbol-resolved at runtime, no offsets. */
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
