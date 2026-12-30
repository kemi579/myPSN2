/* SPDX-License-Identifier: GPL-3.0-or-later */
#ifndef FREEDOM_VOICE_AUDIO_H
#define FREEDOM_VOICE_AUDIO_H

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define FREEDOM_VOICE_SAMPLE_RATE 16000U
#define FREEDOM_VOICE_FRAME_MS 20U
#define FREEDOM_VOICE_FRAME_SAMPLES 320U
#define FREEDOM_VOICE_FRAME_BYTES (FREEDOM_VOICE_FRAME_SAMPLES * sizeof(int16_t))
#define FREEDOM_VOICE_VOLUME_MAX 32768

/* Module errors are distinct from negative libSceAudioOut/libSceAudioIn results. */
typedef enum FreedomVoiceAudioResult {
    FREEDOM_VOICE_OK = 0,
    FREEDOM_VOICE_ERROR_INVALID_ARGUMENT = -22000,
    FREEDOM_VOICE_ERROR_BAD_STATE = -22001,
    FREEDOM_VOICE_ERROR_OUTPUT_OPEN = -22002,
    FREEDOM_VOICE_ERROR_OUTPUT_VOLUME = -22003,
    FREEDOM_VOICE_ERROR_OUTPUT_WRITE = -22004,
    FREEDOM_VOICE_ERROR_OUTPUT_CLOSE = -22005,
    FREEDOM_VOICE_ERROR_INPUT_UNAVAILABLE = -22006,
    FREEDOM_VOICE_ERROR_INPUT_OPEN = -22007,
    FREEDOM_VOICE_ERROR_INPUT_READ = -22008,
    FREEDOM_VOICE_ERROR_INPUT_CLOSE = -22009,
    FREEDOM_VOICE_ERROR_UNSUPPORTED_FORMAT = -22010
} FreedomVoiceAudioResult;

/* Activity values are normalized to 0..1000 (0.0%..100.0% full scale). */
typedef struct FreedomVoiceActivity {
    uint16_t peak;
    uint16_t rms;
    bool active;
} FreedomVoiceActivity;

#define FREEDOM_VOICE_OUTPUT_PENDING_SAMPLES 512U /* 256 native stereo frames. */

typedef struct FreedomVoicePlayback {
    int32_t handle;
    int32_t native_error;
    int32_t volume[2];
    int16_t previous_sample;
    int16_t pending[FREEDOM_VOICE_OUTPUT_PENDING_SAMPLES];
    size_t pending_samples;
} FreedomVoicePlayback;

typedef struct FreedomVoiceMicrophone {
    int32_t handle;
    int32_t native_error;
    int16_t native_pending[256];
    size_t next_native_sample;
} FreedomVoiceMicrophone;

/*
 * Open local mono playback for signed16 16 kHz PCM frames. The implementation
 * converts each frame to the native 48 kHz, 256-sample AudioOut granule.
 * volume is 0..FREEDOM_VOICE_VOLUME_MAX.
 */
/* Call the matching init before open; contexts are not thread-safe. */
void freedom_voice_playback_init(FreedomVoicePlayback *playback);
void freedom_voice_microphone_init(FreedomVoiceMicrophone *microphone);

int freedom_voice_playback_open(FreedomVoicePlayback *playback,
                                int32_t user_id, int32_t volume);
int freedom_voice_playback_write(FreedomVoicePlayback *playback,
                                 const int16_t *samples, size_t sample_count);
int freedom_voice_playback_close(FreedomVoicePlayback *playback);

/*
 * Microphone input uses the same signed16 mono 16 kHz 20 ms frame contract.
 * libSceAudioIn.sprx is resolved lazily; playback has no dependency on it.
 */
int freedom_voice_microphone_open(FreedomVoiceMicrophone *microphone,
                                  int32_t user_id);
int freedom_voice_microphone_read(FreedomVoiceMicrophone *microphone,
                                  int16_t *samples, size_t sample_count);
int freedom_voice_microphone_close(FreedomVoiceMicrophone *microphone);

/* Native status from the most recent operation on an opened/attempted device. */
int32_t freedom_voice_playback_native_error(const FreedomVoicePlayback *playback);
int32_t freedom_voice_microphone_native_error(const FreedomVoiceMicrophone *microphone);

/* Generate a 20 Hz..2 kHz triangle test tone, not speech. */
int freedom_voice_generate_tone(int16_t *samples, size_t sample_count,
                                uint32_t *phase, uint32_t frequency_hz,
                                int32_t amplitude);

/* Measure one 20 ms frame without overflow or unbounded accumulation. */
FreedomVoiceActivity freedom_voice_activity_measure(const int16_t *samples);

const char *freedom_voice_audio_strerror(int result);

#ifdef __cplusplus
}
#endif

#endif
